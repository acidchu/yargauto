package main

// Windows app: a WebView2 window showing the page from the local server, plus three small helpers the page
// calls (pick a folder, guess the YARG songs folder, show a folder in Explorer).

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"unsafe"

	"github.com/jchv/go-webview2"
	"golang.org/x/sys/windows"
)

const webView2Download = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	ole32    = windows.NewLazySystemDLL("ole32.dll")
	dwmapi   = windows.NewLazySystemDLL("dwmapi.dll")
	pMsgBox  = user32.NewProc("MessageBoxW")
	pSendMsg = user32.NewProc("SendMessageW")
	pBrowse  = shell32.NewProc("SHBrowseForFolderW")
	pPathOf  = shell32.NewProc("SHGetPathFromIDListW")
	pShellEx = shell32.NewProc("ShellExecuteW")
	pCoInit  = ole32.NewProc("CoInitializeEx")
	pCoUnin  = ole32.NewProc("CoUninitialize")
	pTaskFr  = ole32.NewProc("CoTaskMemFree")
	pDwmSet  = dwmapi.NewProc("DwmSetWindowAttribute")
)

func init() {
	// the window, WebView2 and the folder dialog all have to stay on the thread that created them
	runtime.LockOSThread()
}

func main() {
	s, err := startServer()
	if err != nil {
		msgBox("YARG Auto Charter", "Couldn't start: "+err.Error(), 0x10)
		return
	}
	dataDir := ""
	if base, err := os.UserCacheDir(); err == nil { // %LocalAppData%
		dataDir = filepath.Join(base, "YARG Auto Charter")
	}
	w := webview2.NewWithOptions(webview2.WebViewOptions{
		AutoFocus: true,
		DataPath:  dataDir,
		WindowOptions: webview2.WindowOptions{
			Title:  "YARG Auto Charter",
			Width:  1360,
			Height: 900,
			IconId: 1, // the icon group in rsrc_windows_amd64.syso (see tools/mkres)
			Center: true,
		},
	})
	if w == nil {
		const msg = "YARG Auto Charter needs the Microsoft Edge WebView2 Runtime, which comes with Windows 11 " +
			"and most up-to-date Windows 10 PCs but seems to be missing here.\n\nOpen the download page now?"
		if msgBox("YARG Auto Charter", msg, 0x4|0x30) == 6 { // MB_YESNO|MB_ICONWARNING -> IDYES
			openURL(webView2Download)
		}
		return
	}
	defer w.Destroy()
	hwnd := uintptr(w.Window())
	darkTitleBar(hwnd)

	// the page only gets the token (and with it the desktop features) when it comes from this server
	w.Init(`if (location.origin === ` + strconv.Quote("http://"+s.addr) + `) window.__YAC__ = { desktop: true, token: ` + strconv.Quote(s.token) + ` };`)
	w.Bind("yacPickFolder", func(start string) string { return pickFolder(hwnd, start) })
	w.Bind("yacDefaultSongsDir", func() string { return guessSongsDir() })
	w.Bind("yacOpenFolder", func(path string) error {
		if st, err := os.Stat(path); err != nil || !st.IsDir() || !filepath.IsAbs(path) {
			return errors.New("that folder doesn't exist")
		}
		return exec.Command("explorer.exe", path).Start()
	})
	w.Navigate(s.URL())
	w.Run()
}

func msgBox(title, text string, flags uintptr) uintptr {
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(text)
	r, _, _ := pMsgBox.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), flags)
	return r
}

func openURL(u string) {
	verb, _ := syscall.UTF16PtrFromString("open")
	target, _ := syscall.UTF16PtrFromString(u)
	pShellEx.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(target)), 0, 0, 1)
}

// darkTitleBar matches the window frame to the page's dark look (Windows 10 20H1 and later; ignored elsewhere).
func darkTitleBar(hwnd uintptr) {
	if pDwmSet.Find() != nil {
		return
	}
	on := int32(1)
	pDwmSet.Call(hwnd, 20, uintptr(unsafe.Pointer(&on)), 4) // DWMWA_USE_IMMERSIVE_DARK_MODE
}

type browseInfo struct {
	owner       uintptr
	root        uintptr
	displayName *uint16
	title       *uint16
	flags       uint32
	callback    uintptr
	lParam      uintptr
	image       int32
}

// browseCallback selects the starting folder once the dialog is up (BFFM_INITIALIZED -> BFFM_SETSELECTIONW).
var browseCallback = windows.NewCallback(func(hwnd, msg, lParam, data uintptr) uintptr {
	if msg == 1 && data != 0 {
		pSendMsg.Call(hwnd, 0x400+103, 1, data)
	}
	return 0
})

// pickFolder shows the Windows folder picker and returns the chosen folder, or "" if cancelled.
func pickFolder(owner uintptr, start string) string {
	pCoInit.Call(0, 0x2) // COINIT_APARTMENTTHREADED; already set up on this thread is fine
	defer pCoUnin.Call()
	title, _ := syscall.UTF16PtrFromString("Choose the folder YARG scans for songs")
	name := make([]uint16, windows.MAX_PATH)
	bi := browseInfo{
		owner:       owner,
		displayName: &name[0],
		title:       title,
		flags:       0x1 | 0x10 | 0x40, // BIF_RETURNONLYFSDIRS | BIF_EDITBOX | BIF_NEWDIALOGSTYLE
		callback:    browseCallback,
	}
	var startPtr *uint16
	if start != "" {
		startPtr, _ = syscall.UTF16PtrFromString(start)
		bi.lParam = uintptr(unsafe.Pointer(startPtr))
	}
	pidl, _, _ := pBrowse.Call(uintptr(unsafe.Pointer(&bi)))
	runtime.KeepAlive(startPtr)
	if pidl == 0 {
		return ""
	}
	defer pTaskFr.Call(pidl)
	buf := make([]uint16, 32768)
	if ok, _, _ := pPathOf.Call(pidl, uintptr(unsafe.Pointer(&buf[0]))); ok == 0 {
		return ""
	}
	return windows.UTF16ToString(buf)
}
