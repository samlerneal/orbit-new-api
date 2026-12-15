package middleware

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/dto"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNormalizeImageStudioRequestReplacesClientSpecification(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(`{"prompt":"  山水  ","aspect":"landscape"}`))
	c.Request.Header.Set("Content-Type", gin.MIMEJSON)

	require.NoError(t, normalizeImageStudioRequest(c))
	storage, err := common.GetBodyStorage(c)
	require.NoError(t, err)
	body, err := storage.Bytes()
	require.NoError(t, err)
	var rewritten dto.ImageRequest
	require.NoError(t, common.UnmarshalBodyReusable(c, &rewritten))
	assert.Contains(t, rewritten.Prompt, "\n场景内容：山水\n")
	rewritten.Prompt = "山水"
	body, err = common.Marshal(rewritten)
	require.NoError(t, err)
	assert.JSONEq(t, `{"model":"gpt-image-2","prompt":"山水","n":1,"size":"1536x1024","quality":"low","response_format":"b64_json","background":"opaque","output_format":"png","stream":false}`, string(body))
}

func TestNormalizeImageStudioRequestAppliesIndependentAspectPolicies(t *testing.T) {
	for _, testCase := range []struct {
		aspect string
		size   string
		ratio  string
	}{
		{aspect: "square", size: "1024x1024"},
		{aspect: "landscape", size: "1536x1024"},
		{aspect: "landscape_4_3", size: "1024x768", ratio: "4:3"},
		{aspect: "portrait_3_4", size: "768x1024", ratio: "3:4"},
		{aspect: "landscape_16_9", size: "1280x720", ratio: "16:9"},
		{aspect: "portrait_9_16", size: "720x1280", ratio: "9:16"},
	} {
		t.Run(testCase.aspect, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(fmt.Sprintf(`{"prompt":"safe","aspect":"%s"}`, testCase.aspect)))
			c.Request.Header.Set("Content-Type", gin.MIMEJSON)

			require.NoError(t, normalizeImageStudioRequest(c))
			storage, err := common.GetBodyStorage(c)
			require.NoError(t, err)
			body, err := storage.Bytes()
			require.NoError(t, err)
			var request dto.ImageRequest
			require.NoError(t, common.Unmarshal(body, &request))
			if testCase.aspect == "square" {
				assert.Equal(t, "输出画布要求：仅生成一张正方形图片，整体画布宽高比严格为1:1，目标尺寸1024×1024。将完整场景重新构图到正方形画布中，不使用横向或竖向画布，不加边框或留白补边。场景里的长条物体、横向景物、竖向人物都不改变画布比例。\n场景内容：safe\n最终输出必须是正方形画布，宽高比1:1，保留主要主体的完整性。", request.Prompt)
			} else if testCase.aspect == "landscape" {
				assert.Equal(t, "输出画布要求：仅生成一张横向图片，整体画布宽高比严格为3:2，目标尺寸宽1536像素、高1024像素。将完整场景重新构图到横向画布中，不使用正方形或竖向画布，不加边框或留白补边。场景里的竖向人物、细长建筑不改变画布比例。\n场景内容：safe\n最终输出必须是横向画布，宽高比3:2，保留主要主体的完整性。", request.Prompt)
			} else {
				assert.Contains(t, request.Prompt, "整体画布宽高比严格为"+testCase.ratio)
				assert.Contains(t, request.Prompt, "\n场景内容：safe\n")
			}
			assert.Equal(t, testCase.aspect == "square", common.GetContextKeyBool(c, constant.ContextKeyImageStudioSquareNormalization))
			assert.Equal(t, testCase.ratio != "", common.GetContextKeyBool(c, constant.ContextKeyImageStudioCanvasNormalization))
			request.Prompt = "safe"
			body, err = common.Marshal(request)
			require.NoError(t, err)
			assert.JSONEq(t, fmt.Sprintf(`{"model":"gpt-image-2","prompt":"safe","n":1,"size":"%s","quality":"low","response_format":"b64_json","background":"opaque","output_format":"png","stream":false}`, testCase.size), string(body))
		})
	}
}

func TestNormalizeImageStudioRequestRejectsInvalidAspectValues(t *testing.T) {
	for _, body := range []string{
		`{"prompt":"safe"}`,
		`{"prompt":"safe","aspect":""}`,
		`{"prompt":"safe","aspect":null}`,
		`{"prompt":"safe","aspect":1}`,
		`{"prompt":"safe","aspect":"xiaohongshu"}`,
		`{"prompt":"safe","aspect":"Square"}`,
		`{"prompt":"safe","aspect":"wide"}`,
		`{"prompt":"safe","aspect":"auto"}`,
		`{"prompt":"safe","aspect":"custom"}`,
	} {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(body))
		c.Request.Header.Set("Content-Type", gin.MIMEJSON)
		require.Error(t, normalizeImageStudioRequest(c), body)
	}
}

func TestNormalizeImageStudioPortraitPolicy(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(`{"prompt":"  safe  ","aspect":"portrait"}`))
	c.Request.Header.Set("Content-Type", gin.MIMEJSON)
	defer common.CleanupBodyStorage(c)
	require.NoError(t, normalizeImageStudioRequest(c))
	var request dto.ImageRequest
	require.NoError(t, common.UnmarshalBodyReusable(c, &request))
	assert.Equal(t, "输出画布要求：仅生成一张竖向图片，整体画布宽高比严格为2:3，目标尺寸宽1024像素、高1536像素。将完整场景重新构图到竖向画布中，不使用正方形或横向画布，不加边框或留白补边。场景里的横向景物、长条物体不改变画布比例。\n场景内容：safe\n最终输出必须是竖向画布，宽高比2:3，保留主要主体的完整性。", request.Prompt)
	assert.Equal(t, "1024x1536", request.Size)
	assert.Equal(t, "low", request.Quality)
	assert.Equal(t, common.GetPointer(uint(1)), request.N)
	assert.False(t, common.GetContextKeyBool(c, constant.ContextKeyImageStudioSquareNormalization))
}

func TestStudioSelectedModelRouting(t *testing.T) {
	for _, model := range []string{"gpt-image-2", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"} {
		t.Run(model, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(fmt.Sprintf(`{"prompt":"sunset","aspect":"portrait_9_16","model":"%s"}`, model)))
			c.Request.Header.Set("Content-Type", gin.MIMEJSON)
			defer common.CleanupBodyStorage(c)
			require.NoError(t, normalizeImageStudioRequest(c))
			routed, _, err := getModelRequest(c)
			require.NoError(t, err)
			assert.Equal(t, model, routed.Model)
			var spec dto.ImageRequest
			require.NoError(t, common.UnmarshalBodyReusable(c, &spec))
			assert.Equal(t, model, spec.Model)
			assert.Equal(t, "720x1280", spec.Size)
		})
	}
	for _, raw := range []string{`"orbit-image-pro/gpt-image-2"`, `"gpt-image-2.6"`, `""`, `null`, `false`, `"GPT-IMAGE-2"`} {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(fmt.Sprintf(`{"prompt":"sunset","aspect":"portrait","model":%s}`, raw)))
		c.Request.Header.Set("Content-Type", gin.MIMEJSON)
		require.Error(t, normalizeImageStudioRequest(c))
		common.CleanupBodyStorage(c)
	}
}

func TestNormalizeImageStudioRequestRejectsUnknownFields(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(`{"prompt":"safe","model":"other"}`))
	c.Request.Header.Set("Content-Type", gin.MIMEJSON)

	require.Error(t, normalizeImageStudioRequest(c))
}

func TestNormalizeImageStudioRequestEnforcesUnicodeAndSpecificationBoundaries(t *testing.T) {
	testCases := []struct {
		name     string
		body     string
		accepted bool
	}{
		{name: "empty", body: `{"prompt":"","aspect":"landscape"}`},
		{name: "whitespace", body: `{"prompt":" \t\n ","aspect":"landscape"}`},
		{name: "emoji 4000", body: fmt.Sprintf(`{"prompt":"%s","aspect":"landscape"}`, strings.Repeat("😀", 4000)), accepted: true},
		{name: "emoji 4001", body: fmt.Sprintf(`{"prompt":"%s","aspect":"landscape"}`, strings.Repeat("😀", 4001))},
		{name: "Chinese 4000", body: fmt.Sprintf(`{"prompt":"%s","aspect":"landscape"}`, strings.Repeat("山", 4000)), accepted: true},
		{name: "square Chinese 4000", body: fmt.Sprintf(`{"prompt":"%s","aspect":"square"}`, strings.Repeat("山", 4000)), accepted: true},
		{name: "square Chinese 4001", body: fmt.Sprintf(`{"prompt":"%s","aspect":"square"}`, strings.Repeat("山", 4001))},
		{name: "combining 4000", body: fmt.Sprintf(`{"prompt":"%s","aspect":"landscape"}`, strings.Repeat("e\u0301", 2000)), accepted: true},
	}
	for _, field := range []string{
		"model", "size", "n", "quality", "output_format", "response_format",
		"background", "stream", "group", "url", "file",
	} {
		testCases = append(testCases, struct {
			name     string
			body     string
			accepted bool
		}{name: "rejects client " + field, body: fmt.Sprintf(`{"prompt":"safe","aspect":"landscape","%s":"override"}`, field)})
	}

	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/pg/images/generations", strings.NewReader(testCase.body))
			c.Request.Header.Set("Content-Type", gin.MIMEJSON)

			err := normalizeImageStudioRequest(c)
			if !testCase.accepted {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			storage, storageErr := common.GetBodyStorage(c)
			require.NoError(t, storageErr)
			body, bodyErr := storage.Bytes()
			require.NoError(t, bodyErr)
			require.Contains(t, string(body), `"model":"gpt-image-2"`)
		})
	}
}

func TestImageStudioNormalizationDoesNotChangePublicImageOrPlaygroundChatRequests(t *testing.T) {
	testCases := []struct {
		name          string
		path          string
		body          string
		expectedModel string
	}{
		{name: "public image", path: "/v1/images/generations", body: `{"model":"dall-e-3","prompt":"public"}`, expectedModel: "dall-e-3"},
		{name: "playground chat", path: "/pg/chat/completions", body: `{"model":"chat-model","group":"default"}`, expectedModel: "chat-model"},
	}
	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", testCase.path, strings.NewReader(testCase.body))
			c.Request.Header.Set("Content-Type", gin.MIMEJSON)

			modelRequest, _, err := getModelRequest(c)
			require.NoError(t, err)
			require.Equal(t, testCase.expectedModel, modelRequest.Model)
			storage, storageErr := common.GetBodyStorage(c)
			require.NoError(t, storageErr)
			body, bodyErr := storage.Bytes()
			require.NoError(t, bodyErr)
			require.JSONEq(t, testCase.body, string(body))
		})
	}
}
