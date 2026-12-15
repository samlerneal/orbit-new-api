package service

import (
	"errors"
	"net"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"gorm.io/gorm"
)

// ImageStudioModel remains the fallback for clients and saved jobs predating model selection.
const ImageStudioModel = "gpt-image-2"

var studioModels = map[string]struct{}{
	ImageStudioModel:         {},
	"gpt-image-2.5-sunburst": {}, "gpt-image-2.5-flare": {},
	"gpt-image-2.6-sunburst": {}, "gpt-image-2.6-flare": {},
}

func IsImageStudioModel(name string) bool {
	_, supported := studioModels[name]
	return supported
}

// Binding is model-independent. The distributor enforces the specific model
// against the token again after normalizing each submitted request.
func allowsStudioModel(token *model.Token) bool {
	if !token.ModelLimitsEnabled {
		return true
	}
	limits := token.GetModelLimitsMap()
	for name := range studioModels {
		if limits[ratio_setting.FormatMatchingModelName(name)] {
			return true
		}
	}
	return false
}

// These closed enums are safe to return; never expose upstream/DB error text.
const (
	StudioKeyInvalid     = "IMAGE_STUDIO_KEY_INVALID"
	StudioKeyQuota       = "IMAGE_STUDIO_KEY_QUOTA"
	StudioKeyAccess      = "IMAGE_STUDIO_KEY_ACCESS"
	StudioKeyChanged     = "IMAGE_STUDIO_FUNDING_CHANGED"
	StudioKeyUnavailable = "IMAGE_STUDIO_KEY_UNAVAILABLE"
)

type ImageStudioKeyDetails struct {
	Tail           string `json:"tail"`
	Status         string `json:"status"`
	RemainingQuota int    `json:"remaining_quota"`
	Unlimited      bool   `json:"unlimited"`
	ExpiresAt      int64  `json:"expires_at"`
}

type ImageStudioFunding struct {
	Mode     string                 `json:"mode"`
	Revision string                 `json:"revision"`
	Key      *ImageStudioKeyDetails `json:"key"`
}

func FindImageStudioSubmittedKey(value string) (*model.Token, string) {
	key := strings.TrimPrefix(strings.TrimSpace(value), "sk-")
	if len(key) < 16 || len(key) > 128 {
		return nil, StudioKeyInvalid
	}
	// Channel suffixes and bearer headers are not accepted by this UI.
	for _, char := range key {
		if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9') {
			return nil, StudioKeyInvalid
		}
	}
	token, err := model.FindImageStudioToken(key)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, StudioKeyInvalid
	}
	if err != nil {
		return nil, StudioKeyUnavailable
	}
	return token, ""
}

// ValidateImageStudioKey enforces token policy before channel selection. Wallet
// pre-consumption still uses the normal relay billing path, never the actor's.
func ValidateImageStudioKey(token *model.Token, clientIP string) (*model.UserBase, string, string) {
	if token == nil || token.Status != common.TokenStatusEnabled ||
		(token.ExpiredTime != -1 && token.ExpiredTime < common.GetTimestamp()) {
		return nil, "", StudioKeyInvalid
	}
	if !token.UnlimitedQuota && token.RemainQuota <= 0 {
		return nil, "", StudioKeyQuota
	}
	if limits := token.GetIpLimits(); len(limits) > 0 {
		ip := net.ParseIP(clientIP)
		if ip == nil || !common.IsIpInCIDRList(ip, limits) {
			return nil, "", StudioKeyAccess
		}
	}
	if !allowsStudioModel(token) {
		return nil, "", StudioKeyAccess
	}
	// Fresh identity/policy read: a deleted or disabled owner must not be revived
	// by a stale token or user cache. The existing billing path checks live funds.
	user, err := model.GetUserById(token.UserId, false)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, "", StudioKeyInvalid
	}
	if err != nil {
		return nil, "", StudioKeyUnavailable
	}
	if user.Status != common.UserStatusEnabled {
		return nil, "", StudioKeyInvalid
	}
	group := user.Group
	if token.Group != "" {
		if _, allowed := GetUserUsableGroups(group)[token.Group]; !allowed {
			return nil, "", StudioKeyAccess
		}
		group = token.Group
		if group != "auto" && !ratio_setting.ContainsGroupRatio(group) {
			return nil, "", StudioKeyAccess
		}
	}
	return user.ToBaseUser(), group, ""
}

func ReadImageStudioFunding(binding *model.ImageStudioKey, clientIP string) (*ImageStudioFunding, string) {
	funding := &ImageStudioFunding{Mode: binding.Mode, Revision: binding.Revision}
	if binding.TokenID == 0 {
		return funding, ""
	}
	token, err := model.GetImageStudioBoundToken(binding)
	if err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, StudioKeyUnavailable
		}
		funding.Key = &ImageStudioKeyDetails{Tail: binding.KeyTail, Status: StudioKeyInvalid}
		return funding, ""
	}
	_, _, code := ValidateImageStudioKey(token, clientIP)
	if code == StudioKeyUnavailable {
		return nil, code
	}
	funding.Key = DescribeImageStudioKey(token, code)
	return funding, ""
}

func DescribeImageStudioKey(token *model.Token, code string) *ImageStudioKeyDetails {
	if code == "" {
		code = "valid"
	}
	tail := token.Key
	if len(tail) > 4 {
		tail = tail[len(tail)-4:]
	}
	return &ImageStudioKeyDetails{Tail: tail, Status: code, RemainingQuota: token.RemainQuota, Unlimited: token.UnlimitedQuota, ExpiresAt: token.ExpiredTime}
}
