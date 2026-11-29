// /api/room/<4 碼房號>/<create|info|ws> 轉給該房號的 Durable Object（正式站由 Pages Functions 呼叫，本機測試由 dev.js 呼叫）
export async function handleApi(request, env) {
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/api\/room\/(\d{4})\/(create|info|ws)$/);
  if (!m) {
    return new Response(JSON.stringify({ error: 'not found' }), {
      status: 404, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    });
  }
  const stub = env.ROOMS.get(env.ROOMS.idFromName('room-' + m[1]));
  return stub.fetch(request);
}
