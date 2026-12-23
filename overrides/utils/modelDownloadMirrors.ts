import {
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  moveAsync,
} from 'expo-file-system/legacy';
import { ResourceFetcherUtils } from 'react-native-executorch/legacy';

/**
 * 国内可直连的 Hugging Face 镜像，按优先级排列。
 * 这些镜像与 huggingface.co 保持相同的仓库路径结构，可直接替换域名，
 * 返回的文件与官方源完全一致（同一内容哈希）。
 */
export const HUGGINGFACE_MIRROR_HOSTS = [
  'hf-mirror.com',
  'hf-cdn.sufy.com',
] as const;

const HUGGINGFACE_HOST = 'huggingface.co';
const PROBE_TIMEOUT_MS = 5000;
const DIRECTORY = `${documentDirectory}react-native-executorch/`;

/** 已探测出的可用镜像域名缓存；null 表示所有镜像均不可用。 */
let reachableMirrorHost: string | null | undefined;
let probeInFlight: Promise<string | null> | null = null;

export const isHuggingFaceUrl = (url: string): boolean => {
  try {
    return new URL(url).hostname === HUGGINGFACE_HOST;
  } catch {
    return false;
  }
};

export const withHost = (url: string, host: string): string =>
  url.replace(/^(https?:\/\/)huggingface\.co(\/|$)/, `$1${host}$2`);

const makeCancellationFlag = (cancellation?: Promise<void>) => {
  let cancelled = false;
  cancellation?.then(() => {
    cancelled = true;
  });
  return () => cancelled;
};

/** 用极小范围的 GET 探测单个 URL 是否能接通并真正返回文件。 */
const probeUrl = async (
  url: string,
  isCancelled: () => boolean,
  cancellation?: Promise<void>
): Promise<boolean> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  cancellation?.then(() => controller.abort());
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
      signal: controller.signal,
    });
    // 2xx（含 206 Partial Content）说明可接通且能拿到真实文件；
    // 镜像站返回的错误页通常是 4xx/5xx 或 HTML，不能算成功。
    const ok = response.ok && response.status < 300;
    try {
      await response.body?.cancel();
    } catch {
      // 忽略取消响应体时的异常
    }
    return ok && !isCancelled();
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * 依次探测国内镜像，返回第一个可接通的镜像域名。
 * 全部不可用时返回 null，交由调用方回退到官方 huggingface.co。
 */
const detectReachableMirror = async (
  sampleUrl: string,
  cancellation?: Promise<void>
): Promise<string | null> => {
  const isCancelled = makeCancellationFlag(cancellation);
  for (const host of HUGGINGFACE_MIRROR_HOSTS) {
    if (isCancelled()) return null;
    if (await probeUrl(withHost(sampleUrl, host), isCancelled, cancellation)) {
      return host;
    }
  }
  return null;
};

/**
 * 为一个模型资源 URL 解析出实际可下载的 URL。
 * - 非 huggingface.co 链接（魔搭、自定义、本地等）原样返回。
 * - huggingface.co 链接自动探测国内镜像，找到可接通的就用镜像，否则回退官方源。
 *
 * 探测结果会缓存，避免同一模型的 .pte / tokenizer / config 逐个重复探测。
 */
export const resolveReachableSource = async (
  source: string,
  cancellation?: Promise<void>
): Promise<string> => {
  if (!isHuggingFaceUrl(source)) return source;

  if (reachableMirrorHost === undefined) {
    if (!probeInFlight) {
      probeInFlight = detectReachableMirror(source)
        .then((host) => {
          reachableMirrorHost = host;
          return host;
        })
        .finally(() => {
          probeInFlight = null;
        });
    }
    await probeInFlight;
    if (makeCancellationFlag(cancellation)()) return source;
  }

  return reachableMirrorHost ? withHost(source, reachableMirrorHost) : source;
};

/** 仅用于测试：重置镜像探测缓存。 */
export const resetMirrorCacheForTests = () => {
  reachableMirrorHost = undefined;
  probeInFlight = null;
};

const canonicalFileUri = (canonicalUrl: string) =>
  `${DIRECTORY}${ResourceFetcherUtils.getFilenameFromUri(canonicalUrl)}`;

/** 原始 URL 对应的本地文件是否已存在（即该资源已下载并对齐完毕）。 */
export const hasCanonicalDownload = async (
  canonicalUrl: string
): Promise<boolean> => {
  try {
    return (await getInfoAsync(canonicalFileUri(canonicalUrl))).exists;
  } catch {
    return false;
  }
};

/**
 * ResourceFetcher 以「实际下载 URL」派生本地文件名，而引擎加载与完整性校验
 * 以「模型记录中的原始 URL」派生文件名。使用镜像下载后，把文件移动到原始
 * URL 对应的文件名，保证下载、加载、校验、删除全链路一致。
 */
export const alignDownloadedFileName = async (
  downloadedUrl: string,
  canonicalUrl: string
): Promise<void> => {
  const fromName = ResourceFetcherUtils.getFilenameFromUri(downloadedUrl);
  const toName = ResourceFetcherUtils.getFilenameFromUri(canonicalUrl);
  if (fromName === toName) return;

  const from = `${DIRECTORY}${fromName}`;
  const to = `${DIRECTORY}${toName}`;
  const fromInfo = await getInfoAsync(from);
  if (!fromInfo.exists) return;

  const toInfo = await getInfoAsync(to);
  if (toInfo.exists) {
    await deleteAsync(to, { idempotent: true });
  }
  await moveAsync({ from, to });
};
