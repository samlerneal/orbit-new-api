package model

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/logger"
)

// ImageStudioKey stores a delegation, never a second copy of the credential.
// Keep the row after removal: its revision prevents stale tabs charging a
// different funding source after another tab changes or removes the binding.
type ImageStudioKey struct {
	UserID    int    `gorm:"primaryKey;autoIncrement:false" json:"-"`
	TokenID   int    `json:"-"`
	KeyHash   string `gorm:"type:varchar(64)" json:"-"`
	KeyTail   string `gorm:"type:varchar(4)" json:"-"`
	Mode      string `gorm:"type:varchar(16)" json:"-"`
	Revision  string `gorm:"type:varchar(36)" json:"-"`
	UpdatedAt int64  `gorm:"autoUpdateTime" json:"-"`
}

var ErrImageStudioKeyConflict = errors.New("image studio funding changed")

func ImageStudioKeyHash(key string) string {
	digest := sha256.Sum256([]byte(key))
	return hex.EncodeToString(digest[:])
}

func GetImageStudioKey(userID int) (*ImageStudioKey, error) {
	var binding ImageStudioKey
	err := DB.Where("user_id = ?", userID).First(&binding).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return &ImageStudioKey{UserID: userID, Mode: "account", Revision: "0"}, nil
	}
	return &binding, err
}

// StoreImageStudioKey compares revisions atomically, including the first insert.
func StoreImageStudioKey(binding *ImageStudioKey, expectedRevision string) error {
	binding.Revision = common.GetUUID()
	var result *gorm.DB
	if expectedRevision == "0" {
		result = DB.Clauses(clause.OnConflict{DoNothing: true}).Create(binding)
	} else {
		result = DB.Model(&ImageStudioKey{}).
			Where("user_id = ? AND revision = ?", binding.UserID, expectedRevision).
			Select("token_id", "key_hash", "key_tail", "mode", "revision", "updated_at").Updates(binding)
	}
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrImageStudioKeyConflict
	}
	return nil
}

// Do not let GORM traces interpolate a submitted secret, even on DB errors.
// Read current DB policy without refreshing a possibly newer quota cache.
func FindImageStudioToken(key string) (*Token, error) {
	var token Token
	err := DB.Session(&gorm.Session{Logger: logger.Default.LogMode(logger.Silent)}).
		Where(commonKeyCol+" = ?", key).First(&token).Error
	return &token, err
}

func GetImageStudioBoundToken(binding *ImageStudioKey) (*Token, error) {
	var token Token
	if err := DB.First(&token, binding.TokenID).Error; err != nil {
		return nil, err
	}
	if ImageStudioKeyHash(token.Key) != binding.KeyHash {
		return nil, gorm.ErrRecordNotFound
	}
	return &token, nil
}
