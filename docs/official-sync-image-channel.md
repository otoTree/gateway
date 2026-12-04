# GPT Image 2 图片接口

本文档是“官方同步图像渠道”的对外调用文档。调用方只需要平台地址、平台 API Key 和平台模型 ID。

## 接口地址

```http
POST /v1/images/generations
GET  /v1/tasks/{task_id}
```

请求地址示例：

```text
https://your-gateway.example.com
```

## 认证

所有请求都使用平台 API Key：

```http
Authorization: Bearer sk-gw-xxxxxxxx
Content-Type: application/json
```

不要在请求中传上游 GPT Image 2 API Key。调用方只使用平台颁发的 `sk-gw-*` 密钥。

## 文生图

### 请求

```bash
curl --request POST \
  'https://your-gateway.example.com/v1/images/generations' \
  --header 'Authorization: Bearer sk-gw-xxxxxxxx' \
  --header 'Content-Type: application/json' \
  --data '{
    "model": "gpt-image-2-101",
    "prompt": "一只坐在窗边看雨的橘猫，写实摄影风格",
    "size": "1024x1024",
    "output_format": "png",
    "output_compression": 90
  }'
```

### 请求字段

| 字段 | 类型 | 必填 | 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `model` | string | 是 | `gpt-image-2-101` | 平台后台配置的模型 ID |
| `prompt` | string | 是 | `一只橘猫` | 图片描述，不能为空 |
| `size` | string | 否 | `1024x1024` | 输出尺寸 |
| `output_format` | string | 否 | `png` | 输出格式 |
| `output_compression` | number | 否 | `90` | 图片压缩参数 |

本渠道每次请求最多生成一张图片。

### 创建响应

请求接受后立即返回 HTTP `202`：

```json
{
  "id": "img_01hxyz...",
  "object": "image.generation",
  "status": "processing",
  "stage": "processing",
  "model": "gpt-image-2-101",
  "images": [],
  "usage": {
    "estimated_credits": 7.5,
    "captured_credits": 0
  },
  "error": null
}
```

保存响应中的 `id`，后续使用它查询结果。

## 图生图

图生图仍然调用同一个接口，只增加 `reference_images`。可以传入一张或多张参考图，数量由上游接口决定。

### 请求

```bash
curl --request POST \
  'https://your-gateway.example.com/v1/images/generations' \
  --header 'Authorization: Bearer sk-gw-xxxxxxxx' \
  --header 'Content-Type: application/json' \
  --data '{
    "model": "gpt-image-2-101",
    "prompt": "保留人物主体，将背景改成日落海边",
    "reference_images": [
      "https://example.com/reference.png"
    ],
    "size": "1024x1024",
    "output_format": "png"
  }'
```

### 图生图请求字段

`reference_images` 必须是 HTTP(S) 图片 URL 数组：

```json
{
  "reference_images": [
    "https://example.com/reference.png"
  ]
}
```

以下写法会失败：

```json
"reference_images": "https://example.com/reference.png"
```

数组可以包含多张图片；实际数量和上游是否接受由上游接口决定。

参考图也可以使用上一次完成任务返回的 `images[0].url`。

### 创建响应

图生图创建响应与文生图相同，返回 HTTP `202`：

```json
{
  "id": "img_01hxyz-edit...",
  "object": "image.generation",
  "status": "processing",
  "stage": "processing",
  "model": "gpt-image-2-101",
  "images": [],
  "usage": {
    "estimated_credits": 7.5,
    "captured_credits": 0
  },
  "error": null
}
```

## 查询生成结果

### 请求

```bash
curl --request GET \
  'https://your-gateway.example.com/v1/tasks/img_01hxyz...' \
  --header 'Authorization: Bearer sk-gw-xxxxxxxx'
```

### 处理中响应

任务尚未完成时：

```json
{
  "id": "img_01hxyz...",
  "status": "processing",
  "stage": "provider_processing",
  "images": [],
  "error": null
}
```

客户端应继续查询，直到 `status` 变为 `completed` 或 `failed`。建议查询间隔为 2 至 5 秒。

### 完成响应

任务完成时返回 HTTP `200`：

```json
{
  "id": "img_01hxyz...",
  "object": "image.generation",
  "status": "completed",
  "stage": "completed",
  "model": "gpt-image-2-101",
  "images": [
    {
      "url": "https://your-gateway.example.com/media/media_01hxyz...?expires=1788459164&signature=...",
      "mime_type": "image/png",
      "size": "1024x1024"
    }
  ],
  "usage": {
    "estimated_credits": 7.5,
    "captured_credits": 7.5
  },
  "error": null
}
```

图片地址是可直接访问的网关 URL。使用 `images[0].url` 展示或下载图片即可。

上游返回格式可以是 `data[].b64_json`，也可以是 `data[].url`。网关会自动兼容这两种格式：如果上游返回 URL，网关会先下载图片并写入对象存储；如果上游返回 Base64，网关会先解码再写入对象存储。对外始终只返回网关生成的 `images[].url`，不会直接透传上游地址或 Base64。

### 失败响应

任务失败时仍通过任务查询返回 HTTP `200`，通过 `status` 判断业务结果：

```json
{
  "id": "img_01hxyz...",
  "object": "image.generation",
  "status": "failed",
  "stage": "failed",
  "model": "gpt-image-2-101",
  "images": [],
  "usage": {
    "estimated_credits": 7.5,
    "captured_credits": 0
  },
  "error": {
    "code": "provider_http_503",
    "message": "Upstream image provider returned HTTP 503."
  }
}
```

## 响应字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 平台生成的图片任务 ID |
| `object` | string | 成功/失败标准响应为 `image.generation` |
| `status` | string | `processing`、`completed` 或 `failed` |
| `stage` | string | 当前任务阶段 |
| `model` | string | 本次请求使用的平台模型 ID |
| `images` | array | 完成时包含一项图片；处理中/失败时为空 |
| `images[].url` | string | 网关图片访问地址 |
| `images[].mime_type` | string | 图片 MIME，例如 `image/png` |
| `images[].size` | string | 请求的图片尺寸 |
| `usage.estimated_credits` | number | 请求预估积分 |
| `usage.captured_credits` | number | 已实际扣除积分 |
| `error` | object/null | 失败原因；成功时为 `null` |

## 状态判断

客户端只需要根据 `status` 判断：

```text
processing 继续查询
completed   使用 images[0].url
failed      读取 error.code 和 error.message
```

不能只根据 HTTP 状态判断图片是否完成。创建请求的 HTTP 状态是 `202`，任务查询通常是 `200`，业务结果由响应中的 `status` 表示。

## 常见错误

| 错误码 | 说明 |
| --- | --- |
| `missing_api_token` | 没有携带平台 API Key |
| `invalid_api_token` | 平台 API Key 无效 |
| `model_required` | 缺少 `model` |
| `model_not_found` | 平台模型不存在、未启用或无权限 |
| `prompt_required` | 缺少有效的 `prompt` |
| `invalid_reference_images` | `reference_images` 格式错误 |
| `reference_image_fetch_failed` | 参考图无法下载或 URL 已失效 |
| `provider_http_401` | 上游 API Key 无效 |
| `provider_http_4xx` | 上游返回 4xx |
| `provider_http_5xx` | 上游返回 5xx |
| `provider_timeout` | 上游请求超时 |
| `provider_result_missing` | 上游没有返回图片数据 |
| `provider_result_invalid` | 上游图片数据无效 |
| `media_storage_unavailable` | 图片无法保存 |
| `media_artifact_persist_failed` | 图片已保存，但结果记录失败 |

## 完整调用示例

```bash
GATEWAY_URL="https://your-gateway.example.com"
PLATFORM_API_KEY="sk-gw-xxxxxxxx"
MODEL_ID="gpt-image-2-101"

# 1. 创建文生图任务
CREATE_RESPONSE=$(curl --silent --request POST \
  "$GATEWAY_URL/v1/images/generations" \
  --header "Authorization: Bearer $PLATFORM_API_KEY" \
  --header "Content-Type: application/json" \
  --data "{\"model\":\"$MODEL_ID\",\"prompt\":\"一座雾中的山间小屋\",\"size\":\"1024x1024\",\"output_format\":\"png\"}")

echo "$CREATE_RESPONSE"

# 2. 从响应中取得 id，然后查询任务
curl --request GET \
  "$GATEWAY_URL/v1/tasks/<TASK_ID>" \
  --header "Authorization: Bearer $PLATFORM_API_KEY"

# 3. status=completed 后读取 images[0].url
```

## 限制

- 每次请求最多生成一张图片。
- 平台管理员可以在该模型配置中填写“平台参考图上限”；留空时不做数量限制，数量和可接受范围由上游接口决定。
- 网关下载上游返回的图片 URL 或图生图参考图时，单次下载超时时间为 30 分钟。
- 第一版不支持 `mask`。
- `reference_images` 必须传 URL，不接受 Base64 字符串或本地文件路径。
- 上游可以返回 `b64_json` 或 `url`；平台统一返回网关媒体 URL，不向调用方暴露上游 Base64 或上游原始地址。
