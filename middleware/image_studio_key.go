package middleware

import (
	"errors"
	"net/http"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// ImageStudioFunding runs AFTER UserAuth, BEFORE rate limits and distribution.
// Actor stays available separately; all relay billing fields belong to payer.
func ImageStudioFunding() gin.HandlerFunc {
	return func(c *gin.Context) {
		actorID := c.GetInt("id")
		if actorID <= 0 || c.GetBool("use_access_token") {
			AbortImageStudioFunding(c, "IMAGE_STUDIO_SESSION_REQUIRED", http.StatusForbidden)
			return
		}
		binding, err := model.GetImageStudioKey(actorID)
		if err != nil {
			AbortImageStudioFunding(c, service.StudioKeyUnavailable, http.StatusServiceUnavailable)
			return
		}
		revision := c.GetHeader("X-Image-Studio-Funding-Revision")
		if revision != binding.Revision && !(revision == "" && binding.Revision == "0") {
			AbortImageStudioFunding(c, service.StudioKeyChanged, http.StatusConflict)
			return
		}
		if binding.Mode == "account" {
			c.Next()
			return
		}
		if binding.Mode != "key" || binding.TokenID == 0 {
			AbortImageStudioFunding(c, service.StudioKeyInvalid, http.StatusForbidden)
			return
		}
		token, err := model.GetImageStudioBoundToken(binding)
		if err != nil {
			code, status := service.StudioKeyUnavailable, http.StatusServiceUnavailable
			if errors.Is(err, gorm.ErrRecordNotFound) {
				code, status = service.StudioKeyInvalid, http.StatusForbidden
			}
			AbortImageStudioFunding(c, code, status)
			return
		}
		payer, group, code := service.ValidateImageStudioKey(token, c.ClientIP())
		if code != "" {
			AbortImageStudioFunding(c, code, http.StatusForbidden)
			return
		}
		common.SetContextKey(c, constant.ContextKeyImageStudioActorID, actorID)
		common.SetContextKey(c, constant.ContextKeyImageStudioUsesKey, true)
		payer.WriteContext(c)
		common.SetContextKey(c, constant.ContextKeyUsingGroup, group)
		if err := SetupContextForToken(c, token); err != nil {
			AbortImageStudioFunding(c, service.StudioKeyUnavailable, http.StatusServiceUnavailable)
			return
		}
		c.Next()
	}
}

func AbortImageStudioFunding(c *gin.Context, code string, status int) {
	c.Set("image_studio_funding_error", code)
	c.AbortWithStatusJSON(status, gin.H{"error": gin.H{"code": code, "message": "Image studio funding could not be verified."}})
}
