// Downloads das fontes do OMIE (omie.es e TF), com prazo e novas tentativas.
//
// Faz um GET a `url`, com até `attempts` tentativas (espera 1 s, depois
// 2 s… entre elas). Cada tentativa tem `timeoutMs` para acabar, incluindo
// ler o corpo. `read(res)` lê e valida a resposta: devolve o resultado, ou
// atira um erro e tenta-se outra vez. Depois da última, atira o último erro.
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function readBoundedBytes(res, maxBytes) {
  const len = Number(res.headers?.get?.('content-length') || 0);
  if (len > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error('corpo demasiado grande');
  }
  if (!res.body?.getReader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`corpo demasiado grande (${buf.length} bytes)`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`corpo demasiado grande (>${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

export async function fetchWithRetry(url, { headers = {}, timeoutMs, attempts = 3, read }) {
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res = null;
    try {
      res = await fetch(url, { signal: ctl.signal, headers, redirect: 'error' });
      return await read(res);
    } catch (e) {
      await res?.body?.cancel?.().catch(() => {});
      ctl.abort();
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
    if (attempt < attempts) await sleep(1000 * attempt);
  }
  throw lastErr || new Error(`falha desconhecida ao ir buscar ${url}`);
}
