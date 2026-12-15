package middleware

import (
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestImageStudioEditCanvas(t *testing.T) {
	const prompt = "retain 720x1280 in the label"
	const history = `[{"prompt":"show 720x1280","aspect":"portrait_9_16"}]`
	for _, model := range []string{
		"gpt-image-2.5-sunburst", "gpt-image-2.5-flare",
		"gpt-image-2.6-sunburst", "gpt-image-2.6-flare",
		"gpt-image-2", "gpt-image-2.6-flare-other",
	} {
		for _, aspect := range []string{"square", "landscape", "portrait", "portrait_3_4", "landscape_4_3", "landscape_16_9", "portrait_9_16"} {
			t.Run(model+"/"+aspect, func(t *testing.T) {
				c, _ := gin.CreateTestContext(httptest.NewRecorder())
				target, ok := constant.ImageStudioAspectByName(aspect)
				require.True(t, ok)
				spec, err := imageStudioSpecification(c, prompt, aspect, "gpt-image-2")
				require.NoError(t, err)
				spec.Model = model
				require.NoError(t, configureImageStudioEdit(&spec, prompt, aspect, history))
				assert.Equal(t, model, spec.Model)
				assert.Equal(t, "low", spec.Quality)
				require.NotNil(t, spec.N)
				assert.Equal(t, uint(1), *spec.N)
				assert.Equal(t, target.Size(), c.GetString(imageStudioExpectedSizeContextKey))
				assert.Equal(t, target.NormalizeCanvas, common.GetContextKeyBool(c, constant.ContextKeyImageStudioCanvasNormalization))
				assert.Contains(t, spec.Prompt, "show 720x1280")
				assert.Contains(t, spec.Prompt, "本轮修改要求："+prompt)
				if aspect == "portrait_9_16" && model != "gpt-image-2" && model != "gpt-image-2.6-flare-other" {
					assert.Equal(t, "864x1536", spec.Size)
					assert.Contains(t, spec.Prompt, "严格为864x1536")
					assert.Contains(t, spec.Prompt, "竖向 9:16（宽 864 像素、高 1536 像素）")
				} else {
					assert.Equal(t, target.Size(), spec.Size)
					assert.Contains(t, spec.Prompt, "严格为"+target.Size())
					assert.NotContains(t, spec.Prompt, "最终输出要求：")
				}
			})
		}
	}
}
