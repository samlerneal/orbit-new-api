package model

import (
	"path/filepath"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func newO031IndexRepairFixture(t *testing.T) *gorm.DB {
	t.Helper()
	previousDB, previousType := DB, common.MainDatabaseType()
	common.SetMainDatabaseType(common.DatabaseTypeSQLite)
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "repair.db")), &gorm.Config{})
	require.NoError(t, err)
	DB = db
	t.Cleanup(func() {
		DB = previousDB
		common.SetMainDatabaseType(previousType)
		sqlDB, err := db.DB()
		require.NoError(t, err)
		require.NoError(t, sqlDB.Close())
	})
	require.NoError(t, db.AutoMigrate(&User{}, &Option{}))
	require.NoError(t, db.Exec("ALTER TABLE users ADD COLUMN internal_id INTEGER NULL").Error)
	for key, value := range map[string]string{
		O031MigrationVersion: "1", O031CleanupState: O031CleanupClean, O031SchemaState: O031SchemaPrepared,
	} {
		require.NoError(t, setO023Option(db, key, value))
	}
	require.NoError(t, db.Exec(`INSERT INTO users (id, username, password, internal_id, quota, used_quota) VALUES (123456, 'existing', 'fixture', 3, 700, 100)`).Error)
	return db
}

func TestStartupRestoresO031IndexAndAllowsUserCreation(t *testing.T) {
	db := newO031IndexRepairFixture(t)
	require.ErrorIs(t, CreateUserWithRetry(&User{Username: "blocked", Password: "fixture"}), ErrO031UserCreationNotReady)
	require.NoError(t, migrateDB())
	user := &User{Username: "registered", Password: "fixture"}
	require.NoError(t, CreateUserWithRetry(user))
	assert.Equal(t, 4, user.InternalId)
	assert.GreaterOrEqual(t, int64(user.Id), UserIDMin)
	assert.LessOrEqual(t, int64(user.Id), UserIDMax)
	var existing struct{ ID, InternalID, Quota, UsedQuota int }
	require.NoError(t, db.Table("users").Select("id, internal_id, quota, used_quota").Where("id = ?", 123456).Scan(&existing).Error)
	assert.Equal(t, 123456, existing.ID)
	assert.Equal(t, 3, existing.InternalID)
	assert.Equal(t, 700, existing.Quota)
	assert.Equal(t, 100, existing.UsedQuota)

	// The SQLite driver rebuilds tables on AlterColumn and drops custom indexes.
	require.NoError(t, db.Migrator().AlterColumn(&User{}, "Email"))
	ready, err := o031InternalIDIndexReady(db)
	require.NoError(t, err)
	require.False(t, ready)
	require.NoError(t, migrateDB())
	require.NoError(t, migrateDB()) // Subsequent restarts remain idempotent.
	require.NoError(t, CreateUserWithRetry(&User{Username: "after-restart", Password: "fixture", AffCode: "after-restart"}))
	assert.Error(t, db.Exec("UPDATE users SET internal_id = 3 WHERE id = ?", user.Id).Error)
}

func TestO031IndexRepairRejectsUnsafeStateWithoutMutation(t *testing.T) {
	for _, tc := range []struct {
		name string
		sql  string
	}{
		{"migration-missing", "DELETE FROM options WHERE key = 'o031_user_id_migration_version'"},
		{"migration-unknown", "UPDATE options SET value = '2' WHERE key = 'o031_user_id_migration_version'"},
		{"cleanup-pending", "UPDATE options SET value = 'pending-v1' WHERE key = 'o031_cache_cleanup_state'"},
		{"schema-marker-missing", "DELETE FROM options WHERE key = 'o031_schema_state'"},
		{"null-id", "UPDATE users SET internal_id = NULL"},
		{"zero-id", "UPDATE users SET internal_id = 0"},
		{"noninteger-id", "UPDATE users SET internal_id = 1.5"},
		{"legacy-public-id", "UPDATE users SET id = 123456789012"},
		{"duplicate-id", "INSERT INTO users (id, username, password, internal_id) VALUES (234567, 'duplicate', 'fixture', 3)"},
		{"nonunique-index", "CREATE INDEX idx_users_internal_id ON users(internal_id)"},
		{"wrong-column", "CREATE UNIQUE INDEX idx_users_internal_id ON users(username)"},
		{"partial-index", "CREATE UNIQUE INDEX idx_users_internal_id ON users(internal_id) WHERE internal_id > 0"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := newO031IndexRepairFixture(t)
			require.NoError(t, db.Exec(tc.sql).Error)
			var schemaBefore, schemaAfter []string
			require.NoError(t, db.Raw("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").Scan(&schemaBefore).Error)
			require.Error(t, RepairO031UserCreationIndex(db))
			require.NoError(t, db.Raw("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").Scan(&schemaAfter).Error)
			assert.Equal(t, schemaBefore, schemaAfter)
		})
	}
}

func TestO031StartupDoesNotCompletePendingMigration(t *testing.T) {
	db := newO031IndexRepairFixture(t)
	require.NoError(t, setO023Option(db, O031CleanupState, O031CleanupPending))
	require.NoError(t, ensureO031UserCreationIndex(db))
	require.ErrorIs(t, CreateUserWithRetry(&User{Username: "blocked", Password: "fixture"}), ErrO031UserCreationNotReady)
	cleanup, present, err := o023OptionValue(db, O031CleanupState)
	require.NoError(t, err)
	assert.True(t, present)
	assert.Equal(t, O031CleanupPending, cleanup)
}

func TestO031StartupSkipsOtherDatabaseTypes(t *testing.T) {
	previous := common.MainDatabaseType()
	t.Cleanup(func() { common.SetMainDatabaseType(previous) })
	for _, dbType := range []common.DatabaseType{common.DatabaseTypeMySQL, common.DatabaseTypePostgreSQL} {
		common.SetMainDatabaseType(dbType)
		assert.NoError(t, ensureO031UserCreationIndex(nil))
	}
}
