// mkres writes rsrc_windows_amd64.syso (icon, manifest, version info) next to the desktop sources.
// `go build` links any .syso in the package folder into the Windows exe.
//
// Usage, from the desktop folder:  cd tools/mkres && go run . ../..
package main

import (
	"fmt"
	"image"
	_ "image/png"
	"os"
	"path/filepath"

	"yargautocharter/tools/mkres/winres"
	"yargautocharter/tools/mkres/winres/version"
)

const appVersion = "1.5.1.0"

func main() {
	dir := "."
	if len(os.Args) > 1 {
		dir = os.Args[1]
	}
	var imgs []image.Image
	for _, s := range []int{256, 64, 48, 32, 24, 16} {
		f, err := os.Open(filepath.Join(dir, "assets", fmt.Sprintf("icon-%d.png", s)))
		check(err)
		img, _, err := image.Decode(f)
		f.Close()
		check(err)
		imgs = append(imgs, img)
	}
	icon, err := winres.NewIconFromImages(imgs)
	check(err)

	rs := &winres.ResourceSet{}
	check(rs.SetIcon(winres.ID(1), icon)) // main_windows.go loads icon group 1 for the window

	rs.SetManifest(winres.AppManifest{
		Identity:            winres.AssemblyIdentity{Name: "YARGAutoCharter"},
		Description:         "YARG Auto Charter",
		DPIAwareness:        winres.DPIPerMonitorV2,
		ExecutionLevel:      winres.AsInvoker,
		UseCommonControlsV6: true,
	})

	var vi version.Info
	vi.SetFileVersion(appVersion)
	vi.SetProductVersion(appVersion)
	for k, v := range map[string]string{
		version.FileDescription:  "YARG Auto Charter",
		version.ProductName:      "YARG Auto Charter",
		version.OriginalFilename: "YARG Auto Charter.exe",
	} {
		check(vi.Set(0, k, v))
	}
	rs.SetVersionInfo(vi)

	out, err := os.Create(filepath.Join(dir, "rsrc_windows_amd64.syso"))
	check(err)
	check(rs.WriteObject(out, winres.ArchAMD64))
	check(out.Close())
	fmt.Println("wrote rsrc_windows_amd64.syso, version", appVersion)
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "mkres:", err)
		os.Exit(1)
	}
}
