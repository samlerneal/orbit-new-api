package openai

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"strconv"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func canvasPolicyPNG(t *testing.T, width, height int) string {
	t.Helper()
	source := image.NewNRGBA(image.Rect(0, 0, width, height))
	draw.Draw(source, source.Bounds(), image.NewUniform(color.NRGBA{128, 128, 128, 255}), image.Point{}, draw.Src)
	for _, corner := range []struct {
		rect image.Rectangle
		fill color.NRGBA
	}{
		{image.Rect(0, 0, 32, 32), color.NRGBA{255, 0, 0, 255}},
		{image.Rect(width-32, 0, width, 32), color.NRGBA{0, 255, 0, 255}},
		{image.Rect(0, height-32, 32, height), color.NRGBA{0, 0, 255, 255}},
		{image.Rect(width-32, height-32, width, height), color.NRGBA{255, 255, 0, 255}},
	} {
		draw.Draw(source, corner.rect, image.NewUniform(corner.fill), image.Point{}, draw.Src)
	}
	var encoded bytes.Buffer
	require.NoError(t, png.Encode(&encoded, source))
	return base64.StdEncoding.EncodeToString(encoded.Bytes())
}

func TestImageStudioFourAspectNormalizationPreservesCanvasAndBilling(t *testing.T) {
	for _, tc := range []struct {
		size                  string
		width, height, sw, sh int
	}{
		{"1024x768", 1024, 768, 1448, 1086},
		{"768x1024", 768, 1024, 1086, 1448},
		{"1280x720", 1280, 720, 1672, 941},
		{"720x1280", 720, 1280, 941, 1672},
	} {
		for _, exact := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/exact=%t", tc.size, exact), func(t *testing.T) {
				width, height := tc.sw, tc.sh
				if exact {
					width, height = tc.width, tc.height
				}
				input := canvasPolicyPNG(t, width, height)
				body := fmt.Sprintf(`{"created":123,"size":"%dx%d","quality":"low","usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7},"data":[{"b64_json":"%s","size":"%dx%d","revised_prompt":"scene","extra":{"preserved":true}}]}`, width, height, input, width, height)
				c, recorder, resp, info := newImageTestContext(t, body, "application/json", false)
				c.Request.URL.Path = "/pg/images/generations"
				c.Set(imageStudioExpectedSizeContextKey, tc.size)
				common.SetContextKey(c, constant.ContextKeyImageStudioCanvasNormalization, true)
				info.PriceData.UsePrice = true
				info.PriceData.AddOtherRatio("n", 1)
				for _, name := range []string{"Content-Encoding", "Content-MD5", "Digest", "Content-Digest", "Repr-Digest", "ETag"} {
					resp.Header.Set(name, "upstream-original")
				}
				usage, apiErr := OpenaiImageHandler(c, info, resp)
				require.Nil(t, apiErr)
				require.NotNil(t, usage)
				assert.Equal(t, 3, usage.PromptTokens)
				assert.Equal(t, 4, usage.CompletionTokens)
				assert.Equal(t, 7, usage.TotalTokens)
				assert.Equal(t, 1.0, info.PriceData.OtherRatios()["n"])
				result := recorder.Body.Bytes()
				assert.Equal(t, strconv.Itoa(len(result)), recorder.Header().Get("Content-Length"))
				for _, name := range []string{"Content-Encoding", "Content-MD5", "Digest", "Content-Digest", "Repr-Digest", "ETag"} {
					assert.Empty(t, recorder.Header().Get(name))
				}
				for _, path := range []string{"created", "quality", "usage", "data.0.revised_prompt", "data.0.extra"} {
					assert.Equal(t, gjson.Get(body, path).Raw, gjson.GetBytes(result, path).Raw, path)
				}
				assert.Equal(t, tc.size, gjson.GetBytes(result, "size").String())
				assert.Equal(t, tc.size, gjson.GetBytes(result, "data.0.size").String())
				encoded := gjson.GetBytes(result, "data.0.b64_json").String()
				if exact {
					assert.Equal(t, input, encoded, "exact pixels must not be recompressed")
				}
				decoded, err := base64.StdEncoding.DecodeString(encoded)
				require.NoError(t, err)
				output, err := png.Decode(bytes.NewReader(decoded))
				require.NoError(t, err)
				assert.Equal(t, image.Rect(0, 0, tc.width, tc.height), output.Bounds())
				assert.Equal(t, color.NRGBA{255, 0, 0, 255}, color.NRGBAModel.Convert(output.At(0, 0)))
				assert.Equal(t, color.NRGBA{0, 255, 0, 255}, color.NRGBAModel.Convert(output.At(tc.width-1, 0)))
				assert.Equal(t, color.NRGBA{0, 0, 255, 255}, color.NRGBAModel.Convert(output.At(0, tc.height-1)))
				assert.Equal(t, color.NRGBA{255, 255, 0, 255}, color.NRGBAModel.Convert(output.At(tc.width-1, tc.height-1)))
			})
		}
	}
}

func TestImageStudioFourAspectNormalizationRejectsUnsafeSources(t *testing.T) {
	for _, tc := range []struct {
		name, size, encoded string
	}{
		{"wrong ratio", "1024x768", imageStudioPNG(1536, 1024)},
		{"upscale", "1024x768", imageStudioPNG(512, 384)},
		{"ratio exceeds tolerance", "1280x720", imageStudioPNG(1672, 942)},
		{"rounding misses target", "1280x720", imageStudioPNG(4000, 2252)},
		{"portrait rounding misses target", "720x1280", imageStudioPNG(2252, 4000)},
		{"oversized", "1024x768", imageStudioHeaderOnly(4100, 3075)},
		{"truncated", "1024x768", imageStudioHeaderOnly(1448, 1086)},
		{"bad compressed", "1024x768", imageStudioBadCompressedData(t, 1448, 1086)},
		{"old landscape remains strict", "1536x1024", imageStudioPNG(2304, 1536)},
		{"old portrait remains strict", "1024x1536", imageStudioPNG(1536, 2304)},
		{"unapproved target", "1600x900", imageStudioPNG(1920, 1080)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, err := common.Marshal(map[string]any{"data": []map[string]string{{"b64_json": tc.encoded}}})
			require.NoError(t, err)
			c, recorder, resp, info := newImageTestContext(t, string(body), "application/json", false)
			c.Request.URL.Path = "/pg/images/edits"
			c.Set(imageStudioExpectedSizeContextKey, tc.size)
			common.SetContextKey(c, constant.ContextKeyImageStudioCanvasNormalization, true)
			usage, apiErr := OpenaiImageHandler(c, info, resp)
			require.NotNil(t, apiErr)
			assert.Nil(t, usage)
			assert.Empty(t, recorder.Body.String(), "invalid pixels cannot enter delivery")
		})
	}
}

func TestImageStudioFourAspectNormalizationRequiresTrustedStudioContext(t *testing.T) {
	body := fmt.Sprintf(`{"data":[{"b64_json":"%s"}]}`, imageStudioPNG(1448, 1086))
	for _, path := range []string{"/pg/images/generations", "/v1/images/generations", "/v1/images/edits"} {
		t.Run(path, func(t *testing.T) {
			c, recorder, resp, info := newImageTestContext(t, body, "application/json", false)
			c.Request.URL.Path = path
			c.Set(imageStudioExpectedSizeContextKey, "1024x768")
			if path != "/pg/images/generations" {
				common.SetContextKey(c, constant.ContextKeyImageStudioCanvasNormalization, true)
			}
			_, apiErr := OpenaiImageHandler(c, info, resp)
			if path == "/pg/images/generations" {
				require.NotNil(t, apiErr)
				assert.Empty(t, recorder.Body.String())
			} else {
				require.Nil(t, apiErr)
				assert.Equal(t, body, recorder.Body.String())
			}
		})
	}
}
