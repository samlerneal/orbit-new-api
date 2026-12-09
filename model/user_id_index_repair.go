package model

import (
	"fmt"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

// ensureO031UserCreationIndex runs after AutoMigrate, which can recreate SQLite
// tables without restoring indexes excluded from the ordinary GORM schema.
func ensureO031UserCreationIndex(db *gorm.DB) error {
	if !common.UsingMainDatabase(common.DatabaseTypeSQLite) {
		return nil
	}
	version, present, err := o023OptionValue(db, O031MigrationVersion)
	if err != nil || !present {
		return err
	}
	if version != "1" {
		return ErrMigrationVersionConflict
	}
	cleanup, _, err := o023OptionValue(db, O031CleanupState)
	if err != nil || cleanup != O031CleanupClean {
		// Never turn an unfinished identity migration into a completed one.
		return err
	}
	return RepairO031UserCreationIndex(db)
}

// RepairO031UserCreationIndex restores only the missing unique index on an
// already completed O-031 database. It never changes IDs, rows, or markers.
func RepairO031UserCreationIndex(db *gorm.DB) error {
	if !common.UsingMainDatabase(common.DatabaseTypeSQLite) {
		return fmt.Errorf("O-031 index repair requires SQLite")
	}
	return db.Transaction(func(tx *gorm.DB) error {
		for key, expected := range map[string]string{
			O031MigrationVersion: "1", O031CleanupState: O031CleanupClean,
		} {
			value, present, err := o023OptionValue(tx, key)
			if err != nil {
				return err
			}
			if !present || value != expected {
				return ErrO031UserCreationNotReady
			}
		}
		if err := AuditO031PreparedSchema(tx); err != nil {
			return err
		}
		var invalid int64
		if err := tx.Raw(`SELECT count(*) FROM users WHERE typeof(internal_id) != 'integer' OR internal_id < 1 OR id < ? OR id > ?`, UserIDMin, UserIDMax).Scan(&invalid).Error; err != nil {
			return err
		}
		if invalid != 0 {
			return fmt.Errorf("O-031 index repair: invalid user IDs: %w", ErrMigrationStateCorrupt)
		}
		var duplicates int64
		if err := tx.Raw("SELECT count(internal_id) - count(DISTINCT internal_id) FROM users").Scan(&duplicates).Error; err != nil {
			return err
		}
		if duplicates != 0 {
			return fmt.Errorf("O-031 index repair: duplicate internal IDs: %w", ErrMigrationStateCorrupt)
		}
		ready, err := o031InternalIDIndexReady(tx)
		if err != nil || ready {
			return err
		}
		if err := tx.Exec("CREATE UNIQUE INDEX idx_users_internal_id ON users(internal_id)").Error; err != nil {
			return err
		}
		return ensureO031UserCreationReady(tx, true)
	})
}
