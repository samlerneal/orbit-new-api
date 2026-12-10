package service

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func taskID(now time.Time, suffix int) string {
	return fmt.Sprintf("%013d-00000000-0000-4000-8000-%012d", now.UnixMilli(), suffix)
}

func TestImageTaskDisconnectDoesNotCancelAndDuplicateCannotRunAgain(t *testing.T) {
	store, err := OpenImageTaskStore(filepath.Join(t.TempDir(), "tasks"))
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close(context.Background())) })
	id := taskID(time.Now(), 1)
	started, release := make(chan struct{}), make(chan struct{})
	parent, cancel := context.WithCancel(context.Background())
	_, err = store.Start(parent, 8, "browser-a", id, "same-input", func(ctx context.Context) error {
		close(started)
		<-release
		assert.NoError(t, ctx.Err())
		return PersistImageTaskResult(ctx, []byte(`{"data":[{"b64_json":"private-image"}]}`))
	})
	require.NoError(t, err)
	<-started
	cancel()
	duplicate, err := store.Start(context.Background(), 8, "browser-a", id, "same-input", func(context.Context) error {
		t.Error("a duplicate submission must not call the paid upstream")
		return nil
	})
	require.NoError(t, err)
	assert.Equal(t, "running", duplicate.State)
	_, err = store.Start(context.Background(), 8, "browser-a", id, "changed-input", nil)
	assert.ErrorIs(t, err, ErrImageTaskConflict)
	close(release)
	require.NoError(t, store.Close(context.Background()))
	result, err := store.Result(8, "browser-a", id)
	require.NoError(t, err)
	assert.Contains(t, string(result), "private-image")
	_, err = store.Result(9, "browser-a", id)
	assert.ErrorIs(t, err, ErrImageTaskNotFound)
	_, err = store.Result(8, "browser-b", id)
	assert.ErrorIs(t, err, ErrImageTaskNotFound)
	files, err := os.ReadDir(store.directory)
	require.NoError(t, err)
	for _, entry := range files {
		data, err := os.ReadFile(filepath.Join(store.directory, entry.Name()))
		require.NoError(t, err)
		assert.NotContains(t, string(data), "private-image", "results must not be plaintext on disk")
	}
	require.NoError(t, store.Acknowledge(8, "browser-a", id))
	require.NoError(t, store.Acknowledge(8, "browser-a", id))
	_, err = store.Result(8, "browser-a", id)
	assert.ErrorIs(t, err, ErrImageTaskGone)
}

func TestImageTaskAdmissionOnePerUserTwoGlobally(t *testing.T) {
	store, err := OpenImageTaskStore(filepath.Join(t.TempDir(), "tasks"))
	require.NoError(t, err)
	release := make(chan struct{})
	t.Cleanup(func() { close(release); require.NoError(t, store.Close(context.Background())) })
	run := func(ctx context.Context) error { <-release; return PersistImageTaskResult(ctx, []byte(`{"data":[]}`)) }
	_, err = store.Start(context.Background(), 1, "a", taskID(time.Now(), 1), "a", run)
	require.NoError(t, err)
	_, err = store.Start(context.Background(), 1, "b", taskID(time.Now(), 2), "b", run)
	assert.ErrorIs(t, err, ErrImageTaskBusy)
	_, err = store.Start(context.Background(), 2, "b", taskID(time.Now(), 3), "b", run)
	require.NoError(t, err)
	_, err = store.Start(context.Background(), 3, "c", taskID(time.Now(), 4), "c", run)
	assert.ErrorIs(t, err, ErrImageTaskBusy)
}

func TestImageTaskExpiryAndRestartNeverRegenerate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "tasks")
	store, err := OpenImageTaskStore(dir)
	require.NoError(t, err)
	now := time.Now()
	id := taskID(now, 1)
	_, err = store.Start(context.Background(), 1, "browser", id, "input", func(ctx context.Context) error {
		return PersistImageTaskResult(ctx, []byte(`{"data":[]}`))
	})
	require.NoError(t, err)
	require.NoError(t, store.Close(context.Background()))
	reopened, err := OpenImageTaskStore(dir)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, reopened.Close(context.Background())) })
	_, err = reopened.Result(1, "browser", id)
	require.NoError(t, err)
	reopened.now = func() time.Time { return now.Add(73 * time.Hour) }
	_, err = reopened.Result(1, "browser", id)
	assert.ErrorIs(t, err, ErrImageTaskGone)
	require.NoError(t, reopened.Cleanup())
	_, err = os.Stat(filepath.Join(dir, id+".image"))
	assert.True(t, os.IsNotExist(err))
	_, err = reopened.Start(context.Background(), 1, "browser", id, "input", nil)
	require.NoError(t, err, "retained tombstone returns old task, never starts a new request")
	_, err = reopened.Start(context.Background(), 1, "browser", taskID(now, 9), "input", nil)
	assert.ErrorIs(t, err, ErrImageTaskInvalid)
}

func TestImageTaskSingleWriterAndInterruptedRecovery(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "tasks")
	store, err := OpenImageTaskStore(dir)
	require.NoError(t, err)
	_, err = OpenImageTaskStore(dir)
	require.Error(t, err, "two live writers must not share a spool")
	id := taskID(time.Now(), 1)
	task := ImageTask{ID: id, ActorID: 1, DeviceHash: imageTaskHash("browser"), State: "running", CreatedAt: time.Now().Unix(), ExpiresAt: time.Now().Add(ImageTaskRetention).Unix()}
	require.NoError(t, store.writeTask(task))
	require.NoError(t, store.Close(context.Background()))
	reopened, err := OpenImageTaskStore(dir)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, reopened.Close(context.Background())) })
	recovered, err := reopened.Get(1, "browser", id)
	require.NoError(t, err)
	assert.Equal(t, "uncertain", recovered.State)
	assert.False(t, recovered.HasResult)
	assert.Empty(t, reopened.active)
}

func TestImageTaskCleanupExpiresOrphanedAtomicWritesWithoutRemovingFreshFiles(t *testing.T) {
	store, err := OpenImageTaskStore(filepath.Join(t.TempDir(), "tasks"))
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close(context.Background())) })
	now := time.Now()
	store.now = func() time.Time { return now }
	for _, name := range []string{".pending-old", "orphan.image", ".pending-fresh"} {
		path := filepath.Join(store.directory, name)
		require.NoError(t, os.WriteFile(path, []byte("ciphertext"), 0600))
		if name != ".pending-fresh" {
			require.NoError(t, os.Chtimes(path, now.Add(-73*time.Hour), now.Add(-73*time.Hour)))
		}
	}
	require.NoError(t, store.Cleanup())
	for _, name := range []string{".pending-old", "orphan.image"} {
		_, err := os.Stat(filepath.Join(store.directory, name))
		assert.True(t, os.IsNotExist(err), name)
	}
	assert.FileExists(t, filepath.Join(store.directory, ".pending-fresh"))
	assert.FileExists(t, filepath.Join(store.directory, ".key"))
}

func TestImageTaskReconcilePreventsLateSubmissionButPreservesStartedWork(t *testing.T) {
	store, err := OpenImageTaskStore(filepath.Join(t.TempDir(), "tasks"))
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close(context.Background())) })
	id := taskID(time.Now(), 7)
	task, err := store.Reconcile(1, "browser", id)
	require.NoError(t, err)
	assert.Equal(t, "not_started", task.State)
	task, err = store.Start(context.Background(), 1, "browser", id, "late-input", func(context.Context) error {
		t.Error("late submission after reconciliation must not generate or bill")
		return nil
	})
	require.NoError(t, err)
	assert.Equal(t, "not_started", task.State)
	_, err = store.Reconcile(2, "browser", id)
	assert.ErrorIs(t, err, ErrImageTaskNotFound)
	_, err = store.Reconcile(1, "other-browser", id)
	assert.ErrorIs(t, err, ErrImageTaskNotFound)
	started, release := make(chan struct{}), make(chan struct{})
	id = taskID(time.Now(), 8)
	_, err = store.Start(context.Background(), 1, "browser", id, "input", func(ctx context.Context) error {
		close(started)
		<-release
		return PersistImageTaskResult(ctx, []byte(`{"data":[]}`))
	})
	require.NoError(t, err)
	<-started
	task, err = store.Reconcile(1, "browser", id)
	require.NoError(t, err)
	assert.Equal(t, "running", task.State)
	close(release)
}
