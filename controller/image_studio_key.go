package controller

import (
	"errors"
	"net/http"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

// ImageStudioKeySettings only accepts an authenticated dashboard session. The
// submitted credential grants image delegation, not login to its owner's account.
func ImageStudioKeySettings(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if c.GetInt("id") <= 0 || c.GetBool("use_access_token") {
		middleware.AbortImageStudioFunding(c, "IMAGE_STUDIO_SESSION_REQUIRED", http.StatusForbidden)
		return
	}
	binding, err := model.GetImageStudioKey(c.GetInt("id"))
	if err != nil {
		middleware.AbortImageStudioFunding(c, service.StudioKeyUnavailable, http.StatusServiceUnavailable)
		return
	}
	if c.Request.Method == http.MethodGet {
		respondImageStudioFunding(c, binding)
		return
	}
	// Strict, small bodies. Never log decoder errors (which may include input).
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1024)
	defer c.Request.Body.Close()
	var fields map[string]string
	if err := common.DecodeJson(c.Request.Body, &fields); err != nil {
		middleware.AbortImageStudioFunding(c, service.StudioKeyInvalid, http.StatusBadRequest)
		return
	}
	for field := range fields {
		if field != "key" && field != "revision" && field != "mode" {
			middleware.AbortImageStudioFunding(c, service.StudioKeyInvalid, http.StatusBadRequest)
			return
		}
	}
	if c.Request.Method == http.MethodPost {
		token, code := service.FindImageStudioSubmittedKey(fields["key"])
		if code == "" {
			_, _, code = service.ValidateImageStudioKey(token, c.ClientIP())
		}
		if code != "" {
			middleware.AbortImageStudioFunding(c, code, http.StatusBadRequest)
			return
		}
		c.JSON(http.StatusOK, gin.H{"success": true, "data": service.DescribeImageStudioKey(token, "")})
		return
	}
	if fields["revision"] != binding.Revision {
		middleware.AbortImageStudioFunding(c, service.StudioKeyChanged, http.StatusConflict)
		return
	}
	oldRevision := binding.Revision
	if c.Request.Method == http.MethodDelete {
		binding.TokenID, binding.KeyHash, binding.KeyTail, binding.Mode = 0, "", "", "account"
	} else if code := updateImageStudioFunding(c, binding, fields); code != "" {
		middleware.AbortImageStudioFunding(c, code, http.StatusBadRequest)
		return
	}
	if err := model.StoreImageStudioKey(binding, oldRevision); err != nil {
		code, status := service.StudioKeyUnavailable, http.StatusServiceUnavailable
		if errors.Is(err, model.ErrImageStudioKeyConflict) {
			code, status = service.StudioKeyChanged, http.StatusConflict
		}
		middleware.AbortImageStudioFunding(c, code, status)
		return
	}
	respondImageStudioFunding(c, binding)
}

func updateImageStudioFunding(c *gin.Context, binding *model.ImageStudioKey, fields map[string]string) string {
	mode := fields["mode"]
	if mode != "key" && mode != "account" {
		return service.StudioKeyInvalid
	}
	if rawKey := fields["key"]; rawKey != "" {
		// No implicit replacement: removal is a separate, explicit action.
		if binding.TokenID != 0 || mode != "key" {
			return service.StudioKeyChanged
		}
		token, code := service.FindImageStudioSubmittedKey(rawKey)
		if code != "" {
			return code
		}
		if _, _, code = service.ValidateImageStudioKey(token, c.ClientIP()); code != "" {
			return code
		}
		binding.TokenID, binding.KeyHash = token.Id, model.ImageStudioKeyHash(token.Key)
		binding.KeyTail = service.DescribeImageStudioKey(token, "").Tail
	}
	if mode == "key" {
		if binding.TokenID == 0 {
			return service.StudioKeyInvalid
		}
		token, err := model.GetImageStudioBoundToken(binding)
		if err != nil {
			return service.StudioKeyInvalid
		}
		if _, _, code := service.ValidateImageStudioKey(token, c.ClientIP()); code != "" {
			return code
		}
	}
	binding.Mode = mode
	return ""
}

func respondImageStudioFunding(c *gin.Context, binding *model.ImageStudioKey) {
	funding, code := service.ReadImageStudioFunding(binding, c.ClientIP())
	if code != "" {
		middleware.AbortImageStudioFunding(c, code, http.StatusServiceUnavailable)
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": funding})
}
