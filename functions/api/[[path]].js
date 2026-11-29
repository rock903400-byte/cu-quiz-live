// 正式站：/api/* 轉給房間服務（Durable Object 綁定在 wrangler.toml）
import { handleApi } from '../../server/src/router.js';

export async function onRequest(context) {
  return handleApi(context.request, context.env);
}
