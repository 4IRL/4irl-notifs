// Command testsink is the harness's recording fake Discord and webhook
// receiver. It serves https with a throwaway CA and exposes a plain-http
// recorder read API. Test-only; never part of the production image.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

func getenvDefault(name string, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	code := run(logger)
	logger.Info("shutdown", "rc", code)
	os.Exit(code)
}

func run(logger *slog.Logger) int {
	caDir := getenvDefault("TESTSINK_CA_DIR", "/run/harness-ca")
	httpsAddr := getenvDefault("TESTSINK_HTTPS_ADDR", ":8443")
	recorderAddr := getenvDefault("TESTSINK_RECORDER_ADDR", ":8080")

	material, err := loadOrCreateTLS(caDir, time.Now())
	if err != nil {
		logger.Error("tls setup failed", "error", err.Error(), "ca_dir", caDir)
		return 1
	}
	caPath := filepath.Join(caDir, caCertFile)
	ready := func() bool {
		_, statErr := os.Stat(caPath)
		return statErr == nil
	}
	logger.Info("start", "https_addr", httpsAddr, "recorder_addr", recorderAddr,
		"ca_path", caPath, "generated_ca", material.Generated)

	rec := &recorder{}
	sinkServer := &http.Server{
		Addr:              httpsAddr,
		Handler:           newSinkHandler(rec, logger),
		TLSConfig:         &tls.Config{Certificates: []tls.Certificate{material.Leaf}, MinVersion: tls.VersionTLS12},
		ReadHeaderTimeout: 10 * time.Second,
	}
	recorderServer := &http.Server{
		Addr:              recorderAddr,
		Handler:           newRecorderHandler(rec, ready),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	failures := make(chan error, 2)
	go func() { failures <- sinkServer.ListenAndServeTLS("", "") }()
	go func() { failures <- recorderServer.ListenAndServe() }()

	rc := 0
	select {
	case <-ctx.Done():
		logger.Info("signal received")
	case err := <-failures:
		if !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server failed", "error", err.Error())
			rc = 1
		}
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := sinkServer.Shutdown(shutdownCtx); err != nil {
		logger.Error("sink shutdown", "error", err.Error())
	}
	if err := recorderServer.Shutdown(shutdownCtx); err != nil {
		logger.Error("recorder shutdown", "error", err.Error())
	}
	return rc
}
