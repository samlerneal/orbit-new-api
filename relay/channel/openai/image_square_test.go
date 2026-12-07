package openai

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"strconv"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

// Narrow corner markers disappear under a center crop; retain them after scaling.
func squarePolicyPNG(t *testing.T, edge int) string {
	t.Helper()
	source := image.NewNRGBA(image.Rect(0, 0, edge, edge))
	draw.Draw(source, source.Bounds(), image.NewUniform(color.NRGBA{128, 128, 128, 255}), image.Point{}, draw.Src)
	for _, marker := range []struct {
		rect image.Rectangle
		fill color.NRGBA
	}{
		{image.Rect(0, 0, 32, 32), color.NRGBA{255, 0, 0, 255}},
		{image.Rect(edge-32, 0, edge, 32), color.NRGBA{0, 255, 0, 255}},
		{image.Rect(0, edge-32, 32, edge), color.NRGBA{0, 0, 255, 255}},
		{image.Rect(edge-32, edge-32, edge, edge), color.NRGBA{255, 255, 0, 255}},
	} {
		draw.Draw(source, marker.rect, image.NewUniform(marker.fill), image.Point{}, draw.Src)
	}
	var encoded bytes.Buffer
	require.NoError(t, png.Encode(&encoded, source))
	return base64.StdEncoding.EncodeToString(encoded.Bytes())
}

func TestImageStudioSquareNormalizationPreservesFullCanvasAndUsage(t *testing.T) {
	for _, edge := range []int{1024, 1254, 2048, 4096} {
		t.Run(strconv.Itoa(edge), func(t *testing.T) {
			input := squarePolicyPNG(t, edge)
			body := fmt.Sprintf(`{"created":123,"size":"%dx%d","quality":"low","usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7},"data":[{"b64_json":"%s","size":"%dx%d","revised_prompt":"scene","extra":{"preserved":true}}]}`, edge, edge, input, edge, edge)
			c, recorder, resp, info := newImageTestContext(t, body, "application/json", false)
			c.Request.URL.Path = "/pg/images/generations"
			c.Set(imageStudioExpectedSizeContextKey, "1024x1024")
			common.SetContextKey(c, constant.ContextKeyImageStudioSquareNormalization, true)
			info.PriceData.UsePrice = true
			info.PriceData.AddOtherRatio("n", 1)
			resp.Header.Set("ETag", "upstream-original")
			resp.Header.Set("Digest", "upstream-original")

			usage, apiErr := OpenaiImageHandler(c, info, resp)

			require.Nil(t, apiErr)
			require.NotNil(t, usage)
			assert.Equal(t, 3, usage.PromptTokens)
			assert.Equal(t, 4, usage.CompletionTokens)
			assert.Equal(t, 7, usage.TotalTokens)
			assert.Equal(t, 1.0, info.PriceData.OtherRatios()["n"])
			result := recorder.Body.Bytes()
			assert.Equal(t, strconv.Itoa(len(result)), recorder.Header().Get("Content-Length"))
			assert.Empty(t, recorder.Header().Get("ETag"))
			assert.Empty(t, recorder.Header().Get("Digest"))
			for _, path := range []string{"created", "quality", "usage", "data.0.revised_prompt", "data.0.extra"} {
				assert.Equal(t, gjson.Get(body, path).Raw, gjson.GetBytes(result, path).Raw, path)
			}
			assert.Equal(t, "1024x1024", gjson.GetBytes(result, "size").String())
			assert.Equal(t, "1024x1024", gjson.GetBytes(result, "data.0.size").String())
			encoded := gjson.GetBytes(result, "data.0.b64_json").String()
			if edge == 1024 {
				assert.Equal(t, input, encoded, "an exact-size image must not be recompressed")
			}
			decoded, err := base64.StdEncoding.DecodeString(encoded)
			require.NoError(t, err)
			output, err := png.Decode(bytes.NewReader(decoded))
			require.NoError(t, err)
			assert.Equal(t, image.Rect(0, 0, 1024, 1024), output.Bounds())
			assert.Equal(t, color.NRGBA{255, 0, 0, 255}, color.NRGBAModel.Convert(output.At(0, 0)))
			assert.Equal(t, color.NRGBA{0, 255, 0, 255}, color.NRGBAModel.Convert(output.At(1023, 0)))
			assert.Equal(t, color.NRGBA{0, 0, 255, 255}, color.NRGBAModel.Convert(output.At(0, 1023)))
			assert.Equal(t, color.NRGBA{255, 255, 0, 255}, color.NRGBAModel.Convert(output.At(1023, 1023)))
		})
	}
}

func TestImageStudioSquareNormalizationRejectsUnsafeSourcesBeforeForwarding(t *testing.T) {
	// A valid IHDR advertising an oversized image must fail before full decode.
	header, err := base64.StdEncoding.DecodeString(imageStudioHeaderOnly(1024, 1024))
	require.NoError(t, err)
	binary.BigEndian.PutUint32(header[16:20], 4097)
	binary.BigEndian.PutUint32(header[20:24], 4097)
	binary.BigEndian.PutUint32(header[29:33], crc32.ChecksumIEEE(header[12:29]))
	for _, tc := range []struct {
		name, encoded string
	}{
		{"landscape", imageStudioPNG(1536, 1024)},
		{"almost square", imageStudioPNG(1254, 1253)},
		{"upscale forbidden", imageStudioPNG(512, 512)},
		{"oversized dimensions", base64.StdEncoding.EncodeToString(header)},
		{"truncated source", imageStudioHeaderOnly(1254, 1254)},
		{"bad compressed data", imageStudioBadCompressedData(t, 1254, 1254)},
		{"oversized PNG", imageStudioPNGWithLength(t, 1024, 1024, imageStudioMaxDecodedBytes+1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, recorder, resp, info := newImageTestContext(t, `{"data":[{"b64_json":"`+tc.encoded+`"}]}`, "application/json", false)
			c.Request.URL.Path = "/pg/images/generations"
			c.Set(imageStudioExpectedSizeContextKey, "1024x1024")
			common.SetContextKey(c, constant.ContextKeyImageStudioSquareNormalization, true)
			info.PriceData.UsePrice = true
			info.PriceData.AddOtherRatio("n", 1)
			usage, apiErr := OpenaiImageHandler(c, info, resp)
			require.NotNil(t, apiErr)
			assert.Nil(t, usage)
			assert.Empty(t, recorder.Body.Bytes())
			assert.False(t, c.Writer.Written())
			assert.Equal(t, 1.0, info.PriceData.OtherRatios()["n"])
		})
	}
}

func TestImageStudioSquareNormalizationDoesNotChangeOtherRoutesOrPolicies(t *testing.T) {
	for _, tc := range []struct {
		name, path, expected, encoded string
		allow, success                bool
	}{
		{"public Images API", "/v1/images/generations", "1024x1024", imageStudioPNG(1254, 1254), true, true},
		{"unmarked square policy", "/pg/images/generations", "1024x1024", imageStudioPNG(1254, 1254), false, false},
		{"landscape exact", "/pg/images/generations", "1536x1024", imageStudioPNG(1536, 1024), false, true},
		{"landscape mismatch", "/pg/images/generations", "1536x1024", imageStudioPNG(1254, 1254), true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := `{"size":"upstream","data":[{"b64_json":"` + tc.encoded + `"}]}`
			c, recorder, resp, info := newImageTestContext(t, body, "application/json", false)
			c.Request.URL.Path = tc.path
			c.Set(imageStudioExpectedSizeContextKey, tc.expected)
			common.SetContextKey(c, constant.ContextKeyImageStudioSquareNormalization, tc.allow)
			_, apiErr := OpenaiImageHandler(c, info, resp)
			if tc.success {
				require.Nil(t, apiErr)
				assert.Equal(t, body, recorder.Body.String())
			} else {
				require.NotNil(t, apiErr)
				assert.Empty(t, recorder.Body.String())
			}
		})
	}
}

func TestImageStudioRejectsOversizedResponseBeforeJSONDecode(t *testing.T) {
	body := strings.Repeat(" ", imageStudioMaxResponseBytes+1024)
	c, recorder, resp, info := newImageTestContext(t, body, "application/json", false)
	c.Request.URL.Path = "/pg/images/generations"
	usage, apiErr := OpenaiImageHandler(c, info, resp)
	require.NotNil(t, apiErr)
	assert.Nil(t, usage)
	assert.Empty(t, recorder.Body.Bytes())
}
