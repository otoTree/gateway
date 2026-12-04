# Tiptotip 生图渠道

渠道协议标识为 `tiptotip-images-sync`。上游同步返回图片，平台在后台执行请求，对客户端返回 `202 + id`，通过任务接口查询结果。

## 后台配置

1. 图片模型页面 → 新增渠道 → **Tiptotip 生图渠道**。
2. 填写上游 API Key。默认 Base URL 为 `https://ai.tiptotip.cn/v1`，可修改为代理地址，地址末尾应包含 `/v1`。
3. 新增图片模型 → **Tiptotip 图片模型**。配置平台模型 ID、上游模型 ID（默认 `gpt-image-2`）、最大输出张数和参考图数量。
4. 为模型渠道配置按张定价，并为客户 API Key 授权该平台模型。

上游固定请求 `POST /images/generations`，采用 Bearer 鉴权和 JSON 请求体。默认请求超时为 600 秒，可配置 1–1800 秒；默认请求并发为 4，可配置 1–100。

模型默认最大输出 4 张、参考图最多 8 张，管理员可分别配置为 1–32；实际上游支持的数量取决于模型。平台支持同一模型绑定多个渠道，沿用现有主备路由和计费规则。无需新增数据库迁移。

## 创建图片任务

```bash
curl 'https://your-gateway.example.com/v1/images/generations' \
  -H "Authorization: Bearer ${TIPTOTIP_API_KEY}" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "后台配置的平台模型ID",
    "prompt": "一只在太空中漂浮的宇航员猫，写实赛博朋克风格",
    "size": "1024x1024",
    "n": 1
  }'
```

| 参数 | 说明 |
| --- | --- |
| `model` | 必填，平台模型 ID；平台自动替换为配置的上游模型 ID |
| `prompt` | 必填，非空提示词 |
| `n` | 正整数，默认 1；不得超过模型配置的输出上限 |
| `size` / `resolution` | 两者只能传一个，原样交给上游处理尺寸转换 |
| `ratio` | 原样转发，例如 `16:9` |
| `watermark` | 原样转发；效果取决于上游模型 |
| `response_format` | `url`（默认）或 `b64_json`；控制上游响应格式，平台最终均返回 `images[].url` |
| `reference_images` | 平台统一参考图字段，HTTP(S) 图片 URL 数组 |
| `image` | 上游兼容别名，单个 HTTP(S) URL 或 URL 数组 |
| `image_urls` | 上游兼容别名，HTTP(S) URL 数组 |

三个参考图字段只能选择一个。平台将单张参考图映射为上游 `image: "URL"`，多张映射为 `image: ["URL", "URL"]`，使用生成接口提交 JSON，由上游读取 URL。客户端无需上传文件，平台也不会下载参考图或将其转换为 Base64。

图生图请求示例：

```json
{
  "model": "后台配置的平台模型ID",
  "prompt": "保留人物主体，将背景改成日落海边",
  "reference_images": ["https://example.com/reference.png"],
  "size": "1024x1024",
  "n": 1
}
```

创建响应为 HTTP `202`，保存其中的 `id`：

```json
{
  "id": "img_...",
  "object": "image.generation",
  "status": "processing",
  "images": [],
  "query_url": "/v1/tasks/img_..."
}
```

## 查询结果

```bash
curl 'https://your-gateway.example.com/v1/tasks/img_...' \
  -H "Authorization: Bearer ${TIPTOTIP_API_KEY}"
```

建议每 2–5 秒查询一次，直到 `status` 为 `completed` 或 `failed`。成功响应示例（省略其他任务字段）：

```json
{
  "id": "img_...",
  "object": "image.generation",
  "status": "completed",
  "images": [
    {
      "url": "https://example.com/output/image.png",
      "mime_type": "image/png",
      "size": "1024x1024"
    }
  ],
  "usage": {
    "estimated_credits": 5,
    "captured_credits": 5
  },
  "error": null
}
```

- 上游返回的所有有效图片均纳入结果和计费。按请求 `n` 预扣，按实际返回张数结算，查询不重复扣费。
- 上游返回 `data[].url` 时直接使用其 URL，链接有效期由上游决定。
- 上游返回 `data[].b64_json` 时，平台将各张图片写入媒体存储并返回网关签名 URL；因此需要配置媒体存储。转存失败会保留结果并重试保存，不重复生成。
- 明确失败会释放冻结金额；上游是否接受请求无法确认时，沿用平台 `submission_unknown` 处理，保留冻结等待管理员核实。
- 本渠道实现的是文生图和 URL 参考图生图。暂不支持文件上传、Mask 和局部蒙版编辑；传入 `mask` 会明确报错。
- 平台对外响应采用任务协议，不直接返回上游 `created + data[]` 结构。
