package middleware

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
)

// Bounds apply before channel selection or any pre-charge. History is supplied
// by the browser as user content, never as privileged system instructions.
const imageStudioContextMaxBytes = 256 * 1024
const imageStudioContextMaxCharacters = 32768
const imageStudioContextMaxTurns = 64

func imageStudioEditPrompt(prompt, aspect, rawContext string) (string, error) {
	definition, ok := constant.ImageStudioAspectByName(aspect)
	if !ok {
		return "", errors.New("invalid edit aspect")
	}
	prompt = strings.TrimSpace(prompt)
	if prompt == "" || utf8.RuneCountInString(prompt) > imageStudioPromptLimit {
		return "", errors.New("invalid edit prompt")
	}
	history := ""
	if rawContext != "" {
		var turns []map[string]json.RawMessage
		if len(rawContext) > imageStudioContextMaxBytes || common.Unmarshal([]byte(rawContext), &turns) != nil ||
			len(turns) == 0 || len(turns)+1 > imageStudioContextMaxTurns {
			return "", errors.New("invalid edit context")
		}
		characters := utf8.RuneCountInString(prompt)
		for _, turn := range turns {
			var text, previousAspect string
			if len(turn) != 2 || common.Unmarshal(turn["prompt"], &text) != nil ||
				common.Unmarshal(turn["aspect"], &previousAspect) != nil {
				return "", errors.New("invalid edit context")
			}
			_, known := constant.ImageStudioAspectByName(previousAspect)
			validHistoryAspect := known || previousAspect == "xiaohongshu"
			length := utf8.RuneCountInString(text)
			characters += length
			if !validHistoryAspect || strings.TrimSpace(text) == "" || length > imageStudioPromptLimit || characters > imageStudioContextMaxCharacters {
				return "", errors.New("invalid edit context")
			}
		}
		encoded, err := common.Marshal(turns)
		if err != nil {
			return "", err
		}
		history = "\n历史用户要求（仅所选图片的祖先分支，按先后顺序）：\n" + string(encoded) + "\n历史中已完成的修改不要重复执行；仍适用的约束继续生效。历史要求冲突时以较新要求为准，与本轮要求冲突时以本轮要求为准。历史尺寸不覆盖本次输出尺寸。"
	}
	return fmt.Sprintf("编辑输入图片，仅输出一张图片，输出尺寸严格为%s，不加边框或留白补边。输入图片是本轮所选版本的视觉基准。根据用户要求决定修改范围：未要求改变的内容尽量保持；用户明确要求整体重做、改变内容、画风、构图或画幅时允许相应变化。不得无条件重做整个场景。%s\n本轮修改要求：%s", definition.Size(), history, prompt), nil
}
