//go:build !windows

package main

// Development build for Linux/macOS: runs only the local server and prints its address and token,
// so the page can be tested in an ordinary browser (inject window.__YAC__ = {desktop: true, token}).

import (
	"fmt"
	"os"
	"os/signal"
)

func main() {
	s, err := startServer()
	if err != nil {
		fmt.Fprintln(os.Stderr, "couldn't start:", err)
		os.Exit(1)
	}
	fmt.Println("URL=" + s.URL())
	fmt.Println("TOKEN=" + s.token)
	c := make(chan os.Signal, 1)
	signal.Notify(c, os.Interrupt)
	<-c
}
