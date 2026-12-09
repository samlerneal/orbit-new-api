package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestRepairCreatesConsistentBackupAndChangesOnlyIndex(t *testing.T) {
	previousType := common.MainDatabaseType()
	t.Cleanup(func() { common.SetMainDatabaseType(previousType) })
	directory := t.TempDir()
	path := filepath.Join(directory, "live.db")
	db, err := gorm.Open(sqlite.Open(path), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, sqlDB.Close()) })
	require.NoError(t, db.Exec("PRAGMA journal_mode=WAL").Error)
	require.NoError(t, db.Exec("CREATE TABLE users(id INTEGER PRIMARY KEY, internal_id INTEGER, quota INTEGER)").Error)
	require.NoError(t, db.Exec("CREATE TABLE options(key TEXT PRIMARY KEY, value TEXT)").Error)
	require.NoError(t, db.Exec("INSERT INTO options VALUES ('o031_user_id_migration_version','1'), ('o031_cache_cleanup_state','clean-v1'), ('o031_schema_state','prepared-v1')").Error)
	require.NoError(t, db.Exec("INSERT INTO users VALUES (123456, 3, 700)").Error)
	backupPath := filepath.Join(directory, "before.db")
	require.NoError(t, repair(path, backupPath))
	info, err := os.Stat(backupPath)
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0600), info.Mode().Perm())
	backupDB, err := gorm.Open(sqlite.Open("file:"+backupPath+"?mode=ro"), &gorm.Config{})
	require.NoError(t, err)
	backupSQL, err := backupDB.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, backupSQL.Close()) })
	var backupQuota, liveQuota, indexes int64
	require.NoError(t, backupDB.Raw("SELECT quota FROM users WHERE id=123456 AND internal_id=3").Scan(&backupQuota).Error)
	require.NoError(t, db.Raw("SELECT quota FROM users WHERE id=123456 AND internal_id=3").Scan(&liveQuota).Error)
	assert.EqualValues(t, 700, backupQuota)
	assert.Equal(t, backupQuota, liveQuota)
	require.NoError(t, backupDB.Raw("SELECT count(*) FROM sqlite_schema WHERE name='idx_users_internal_id'").Scan(&indexes).Error)
	assert.Zero(t, indexes)
	require.NoError(t, db.Raw("SELECT count(*) FROM pragma_index_list('users') WHERE name='idx_users_internal_id' AND \"unique\"=1 AND partial=0").Scan(&indexes).Error)
	assert.EqualValues(t, 1, indexes)
	require.NoError(t, repair(path, filepath.Join(directory, "second.db")))
	assert.Error(t, repair(path, backupPath), "existing backups must never be overwritten")
	assert.Error(t, repair(path, path), "live database must never be used as backup target")
	assert.Error(t, repair(filepath.Join(directory, "missing.db"), filepath.Join(directory, "unused.db")))
}
