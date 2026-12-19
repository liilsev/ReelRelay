#!/usr/bin/env python3
"""Apply the small ReelRelay bridge patch to the pinned upstream FSB source."""
from pathlib import Path
import sys

root = Path(sys.argv[1])
config = root / "config/config.go"
source = config.read_text()
anchor = '\tUserSession    string       `envconfig:"USER_SESSION"`'
if anchor not in source:
    raise SystemExit("FSB config anchor changed; refusing to patch an unknown source version")
source = source.replace(anchor, anchor + '\n\tReelRelayAPISecret string `envconfig:"REELRELAY_API_SECRET"`', 1)
config.write_text(source)

route = r'''package routes

import (
	"crypto/subtle"
	"fmt"
	"net/http"
	"strings"

	"EverythingSuckz/fsb/config"
	"EverythingSuckz/fsb/internal/bot"
	"EverythingSuckz/fsb/internal/utils"
	"github.com/gin-gonic/gin"
)

type reelRelayLinkRequest struct {
	MessageID int `json:"message_id"`
}

func (e *allRoutes) LoadReelRelay(r *Route) {
	r.Engine.POST("/internal/reelrelay/link", func(ctx *gin.Context) {
		secret := config.ValueOf.ReelRelayAPISecret
		provided := ctx.GetHeader("X-ReelRelay-Secret")
		if secret == "" {
			ctx.JSON(http.StatusServiceUnavailable, gin.H{"ok": false, "error": "bridge_not_configured"})
			return
		}
		if len(provided) != len(secret) || subtle.ConstantTimeCompare([]byte(provided), []byte(secret)) != 1 {
			ctx.JSON(http.StatusUnauthorized, gin.H{"ok": false, "error": "unauthorized"})
			return
		}
		var request reelRelayLinkRequest
		if err := ctx.ShouldBindJSON(&request); err != nil || request.MessageID <= 0 {
			ctx.JSON(http.StatusBadRequest, gin.H{"ok": false, "error": "invalid_message_id"})
			return
		}
		worker := bot.GetNextWorker()
		file, err := utils.FileFromMessage(ctx, worker.Client, request.MessageID)
		if err != nil {
			ctx.JSON(http.StatusBadRequest, gin.H{"ok": false, "error": "telegram_media_unavailable"})
			return
		}
		fullHash := utils.PackFile(file.FileName, file.FileSize, file.MimeType, file.ID)
		streamURL := fmt.Sprintf("%s/stream/%d?hash=%s", strings.TrimRight(config.ValueOf.Host, "/"), request.MessageID, utils.GetShortHash(fullHash))
		ctx.JSON(http.StatusOK, gin.H{
			"ok": true,
			"stream_url": streamURL,
			"download_url": streamURL + "&d=true",
			"file_name": file.FileName,
			"file_size": file.FileSize,
			"mime_type": file.MimeType,
		})
	})
}
'''
route_path = root / "internal/routes/reelrelay.go"
route_path.write_text(route)
print("Patched FSB config and added authenticated ReelRelay link endpoint")
