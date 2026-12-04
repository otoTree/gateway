# 火山方舟 Seedream 图片渠道

该渠道适配火山方舟官方图片生成接口：

```http
POST https://ark.cn-beijing.volces.com/api/v3/images/generations
Authorization: Bearer ARK_API_KEY
Content-Type: application/json
```

方舟接口本身是同步接口。平台不会让调用方一直等待，而是在后台执行同步请求，对外提供统一的 taskId 异步协议：

```http
POST /v1/images/generations
GET  /v1/tasks/{taskId}
```

## 后台配置

先在“模型 → 图片模型 → 新增图片渠道”中选择“火山方舟同步图片渠道”。

渠道字段：

| 字段 | 建议值 | 说明 |
| --- | --- | --- |
| Base URL | `https://ark.cn-beijing.volces.com/api/v3` | 可替换为代理地址；不要在末尾重复填写 `/images/generations` |
| API Key | 方舟控制台创建的长效 API Key | 使用 Bearer 鉴权，可在编辑渠道时替换；留空保留原密钥 |
| 请求并发 | 按方舟配额填写 | 限制后台同时占用的同步请求数 |
| 上游请求超时 | `30 分钟` | 单次调用火山方舟图片生成接口的最长等待时间 |

再新增“火山方舟 Seedream 模型”：

| 字段 | 示例 | 说明 |
| --- | --- | --- |
| 平台模型 ID | `seedream-5-pro` | 客户请求中使用的 `model` |
| 上游模型 ID | `doubao-seedream-5-0-pro-260628` | 方舟文档中的模型 ID，可编辑替换 |
| 最大输出张数 | `1` | Seedream 5.0 pro 单图建议填 1；组图模型按实际最大值填写 |
| 最大参考图数 | `10` 或 `14` | 按具体模型能力配置 |

平台固定调用相对于 Base URL 的 `/images/generations` 路径，并把平台模型 ID 替换成上游模型 ID。

## 调用方式

文生图：

```bash
curl --request POST 'https://your-gateway.example.com/v1/images/generations' \
  --header 'Authorization: Bearer sk-gw-xxxxxxxx' \
  --header 'Content-Type: application/json' \
  --data '{
    "model": "seedream-5-pro",
    "prompt": "充满活力的杂志封面肖像",
    "size": "2K",
    "output_format": "png",
    "watermark": false
  }'
```

图生图仍使用同一个平台入口，通过 `reference_images` 传 HTTP(S) URL 数组：

```json
{
  "model": "seedream-5-pro",
  "prompt": "保留主体，将背景改为日落海边",
  "reference_images": [
    "https://example.com/reference.png"
  ],
  "size": "2K",
  "output_format": "png"
}
```

平台会按方舟协议转换为：

```json
{
  "model": "doubao-seedream-5-0-pro-260628",
  "prompt": "保留主体，将背景改为日落海边",
  "image": "https://example.com/reference.png",
  "size": "2K",
  "output_format": "png",
  "stream": false,
  "response_format": "url"
}
```

一张参考图映射成字符串，多张参考图映射成字符串数组。调用方不能直接传上游 `image` 字段，以免绕过平台的 URL 和数量校验。

## 异步任务响应

创建请求立即返回 HTTP `202`：

```json
{
  "id": "img_xxx",
  "object": "image.generation",
  "status": "processing",
  "stage": "processing",
  "model": "seedream-5-pro",
  "images": [],
  "usage": {
    "estimated_credits": 5,
    "captured_credits": 0
  },
  "error": null
}
```

随后查询：

```bash
curl 'https://your-gateway.example.com/v1/tasks/img_xxx' \
  --header 'Authorization: Bearer sk-gw-xxxxxxxx'
```

成功时：

```json
{
  "id": "img_xxx",
  "object": "image.generation",
  "status": "completed",
  "stage": "completed",
  "model": "seedream-5-pro",
  "images": [
    {
      "url": "https://...",
      "size": "2048x2048",
      "mime_type": "image/png"
    }
  ],
  "usage": {
    "estimated_credits": 5,
    "captured_credits": 5
  },
  "error": null
}
```

## 同步接口注意事项

- 平台强制向方舟发送 `stream: false` 和 `response_format: "url"`，调用方传入的同名字段不会改变后台执行模式。
- 平台任务会在返回 `202` 前先写入数据库，客户端可以立即使用 taskId 查询。
- 后台 worker 会在服务重启后继续处理仍处于 `processing` 的同步图片任务。
- 方舟返回多个 `data[]` 项时，平台按有效 URL 数量结算；模型的“最大输出张数”应覆盖组图或图层拆分的最坏情况，避免预冻结不足。
- 当前结果保留方舟返回的图片 URL，URL 的有效期和访问限制以上游为准。
- `status=failed` 时通过 `error.code` 和 `error.message` 判断失败，冻结积分会被释放。

## 官方字段对应关系

| 平台字段 | 方舟字段 |
| --- | --- |
| `model`（平台模型 ID） | `model`（自动替换成上游模型 ID） |
| `reference_images` | `image` |
| `prompt` | `prompt` |
| `size` | `size` |
| `output_format` | `output_format` |
| `watermark` | `watermark` |
| `sequential_image_generation` | 原样传递 |
| `sequential_image_generation_options` | 原样传递 |
| `layer_decomposition` | 原样传递 |
| `optimize_prompt_options` | 原样传递 |
| `tools` | 原样传递 |

官方接口参考：[火山方舟图片生成 API](https://console.volcengine.com/ark/region:cn-beijing/docs/82379/1541523?lang=zh)。
