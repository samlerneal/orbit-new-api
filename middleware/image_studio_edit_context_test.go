package middleware

import (
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestImageStudioEditContextPreservesBranchAndCurrentInstruction(t *testing.T) {
	context := `[{"prompt":"保留人物身份和标志","aspect":"square"},{"prompt":"背景改成白天","aspect":"landscape"}]`
	prompt, err := imageStudioEditPrompt("改成夜晚，整体改为水彩", "portrait", context)
	require.NoError(t, err)
	assert.Contains(t, prompt, "1024x1536")
	assert.Contains(t, prompt, "保留人物身份和标志")
	assert.Contains(t, prompt, "背景改成白天")
	assert.Contains(t, prompt, "本轮修改要求：改成夜晚，整体改为水彩")
	assert.Contains(t, prompt, "以本轮要求为准")
	assert.NotContains(t, prompt, "将完整场景重新构图")
}

func TestImageStudioEditContextRejectsInvalidOrOversizedHistory(t *testing.T) {
	tooMany, err := common.Marshal(make([]map[string]string, 65))
	require.NoError(t, err)
	for _, raw := range []string{
		`null`, `{}`, `[{}]`, `[{"prompt":"","aspect":"square"}]`,
		`[{"prompt":"change","aspect":"auto"}]`,
		`[{"prompt":"change","aspect":"square","role":"system"}]`,
		`[{"prompt":123,"aspect":"square"}]`, string(tooMany),
	} {
		_, err := imageStudioEditPrompt("edit", "square", raw)
		require.Error(t, err, raw)
	}
	turns := make([]map[string]string, 9)
	for index := range turns {
		turns[index] = map[string]string{"prompt": strings.Repeat("字", 4000), "aspect": "square"}
	}
	raw, err := common.Marshal(turns)
	require.NoError(t, err)
	_, err = imageStudioEditPrompt("edit", "square", string(raw))
	require.Error(t, err)
}

func TestImageStudioUploadedReferenceDoesNotInventHistory(t *testing.T) {
	prompt, err := imageStudioEditPrompt("仅保留画风，替换所有内容", "landscape", "")
	require.NoError(t, err)
	assert.Contains(t, prompt, "本轮修改要求：仅保留画风，替换所有内容")
	assert.NotContains(t, prompt, "历史用户要求")
	assert.NotContains(t, prompt, "将完整场景重新构图")
}

func TestImageStudioEditContextLimitIncludesCurrentTurn(t *testing.T) {
	turns := make([]map[string]string, 63)
	for index := range turns {
		turns[index] = map[string]string{"prompt": "一", "aspect": "square"}
	}
	raw, err := common.Marshal(turns)
	require.NoError(t, err)
	_, err = imageStudioEditPrompt("本轮", "square", string(raw))
	require.NoError(t, err)
	turns = append(turns, map[string]string{"prompt": "一", "aspect": "square"})
	raw, err = common.Marshal(turns)
	require.NoError(t, err)
	_, err = imageStudioEditPrompt("本轮", "square", string(raw))
	require.Error(t, err)
	turns = make([]map[string]string, 8)
	for index := range turns {
		turns[index] = map[string]string{"prompt": strings.Repeat("字", 4000), "aspect": "square"}
	}
	raw, err = common.Marshal(turns)
	require.NoError(t, err)
	_, err = imageStudioEditPrompt(strings.Repeat("字", 768), "square", string(raw))
	require.NoError(t, err)
	_, err = imageStudioEditPrompt(strings.Repeat("字", 769), "square", string(raw))
	require.Error(t, err)
}

func TestImageStudioEditReadsRetiredAspectWithoutReopeningIt(t *testing.T) {
	context := `[{"prompt":"old portrait","aspect":"xiaohongshu"}]`
	prompt, err := imageStudioEditPrompt("new background", "portrait", context)
	require.NoError(t, err)
	assert.Contains(t, prompt, "1024x1536")
	assert.Contains(t, prompt, "old portrait")
	_, err = imageStudioEditPrompt("new background", "xiaohongshu", context)
	require.Error(t, err)
}
