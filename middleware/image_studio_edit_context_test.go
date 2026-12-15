package middleware

import (
	"fmt"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func imageStudioEditPrompt(prompt, aspect, rawContext string) (string, error) {
	spec := dto.ImageRequest{Model: "gpt-image-2"}
	err := configureImageStudioEdit(&spec, prompt, aspect, rawContext)
	return spec.Prompt, err
}

func TestImageStudioEditContextKeepsAllFourAspectsAndCurrentSize(t *testing.T) {
	history := `[{"prompt":"first","aspect":"landscape_4_3"},{"prompt":"second","aspect":"portrait_3_4"},{"prompt":"third","aspect":"landscape_16_9"},{"prompt":"fourth","aspect":"portrait_9_16"},{"prompt":"legacy","aspect":"xiaohongshu"}]`
	var turns []map[string]string
	require.NoError(t, common.Unmarshal([]byte(history), &turns))
	encodedHistory, err := common.Marshal(turns)
	require.NoError(t, err)
	for _, tc := range []struct{ aspect, size string }{
		{"landscape_4_3", "1024x768"},
		{"portrait_3_4", "768x1024"},
		{"landscape_16_9", "1280x720"},
		{"portrait_9_16", "720x1280"},
	} {
		t.Run(tc.aspect, func(t *testing.T) {
			prompt, err := imageStudioEditPrompt("only change the color", tc.aspect, history)
			require.NoError(t, err)
			assert.Contains(t, prompt, fmt.Sprintf("输出尺寸严格为%s", tc.size))
			assert.Contains(t, prompt, string(encodedHistory))
			assert.Contains(t, prompt, "本轮修改要求：only change the color")
			assert.Contains(t, prompt, "历史尺寸不覆盖本次输出尺寸")
			assert.NotContains(t, prompt, "将完整场景重新构图")
		})
	}
}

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
