// ─────────────────────────────────────────────────────────────
// TRAIGO Exchange Types
// ─────────────────────────────────────────────────────────────

export type ExchangeId = 'binance' | 'gate' | 'bybit' | 'okx' | 'upbit' | 'bithumb';

export interface ExchangeMeta {
  id:           ExchangeId;
  name:         string;
  nameKr:       string;
  logo:         string;      // emoji
  color:        string;
  hasPassphrase:boolean;
  website:      string;
  apiGuideUrl:  string;
  type:         'global' | 'korean';
  currency:     'USD' | 'KRW';
}

export const EXCHANGE_META: Record<ExchangeId, ExchangeMeta> = {
  binance: {
    id: 'binance', name: 'Binance', nameKr: '바이낸스',
    logo: '🟡', color: '#F0B90B', hasPassphrase: false,
    website: 'https://binance.com', type: 'global', currency: 'USD',
    apiGuideUrl: 'https://www.binance.com/en/support/faq/360002502072',
  },
  gate: {
    id: 'gate', name: 'Gate.io', nameKr: '게이트아이오',
    logo: '🔵', color: '#2354E6', hasPassphrase: false,
    website: 'https://gate.io', type: 'global', currency: 'USD',
    apiGuideUrl: 'https://www.gate.io/myaccount/apiv4keys',
  },
  bybit: {
    id: 'bybit', name: 'Bybit', nameKr: '바이비트',
    logo: '🟠', color: '#F7A600', hasPassphrase: false,
    website: 'https://bybit.com', type: 'global', currency: 'USD',
    apiGuideUrl: 'https://www.bybit.com/app/user/api-management',
  },
  okx: {
    id: 'okx', name: 'OKX', nameKr: 'OKX',
    logo: '⚫', color: '#FFFFFF', hasPassphrase: true,
    website: 'https://okx.com', type: 'global', currency: 'USD',
    apiGuideUrl: 'https://www.okx.com/account/my-api',
  },
  upbit: {
    id: 'upbit', name: 'Upbit', nameKr: '업비트',
    logo: '🟦', color: '#1478FF', hasPassphrase: false,
    website: 'https://upbit.com', type: 'korean', currency: 'KRW',
    apiGuideUrl: 'https://upbit.com/mypage/open_api_info',
  },
  bithumb: {
    id: 'bithumb', name: 'Bithumb', nameKr: '빗썸',
    logo: '🔴', color: '#FF5C00', hasPassphrase: false,
    website: 'https://bithumb.com', type: 'korean', currency: 'KRW',
    apiGuideUrl: 'https://www.bithumb.com/react/member/api-management',
  },
};

export interface ConnectedExchange {
  id:             string;       // UUID from DB
  userId:         string;
  exchange:       ExchangeId;
  nickname:       string;
  apiKeyMasked:   string;       // e.g. "ABCD****1234"
  hasPassphrase:  boolean;
  permissions: {
    read:       boolean;
    trading:    boolean;
    withdrawal: boolean;
  };
  status:         'active' | 'error' | 'testing';
  lastTestAt:     string | null;
  lastTestResult: string | null;
  autoTradingEnabled: boolean;
  isPaper:        boolean;       // paper trading mode
  isTestnet?:     boolean;       // 거래소 테스트넷/데모 환경 여부
  createdAt:      string;
  balance?: {
    total: number;
    available: number;
    currency: string;
  };
}

/**
 * 거래소 잔고 한 줄.
 *
 * 수 칸이 `number | null`인 이유: **0은 「확인된 0」이고 `null`은
 * 「확인하지 못했다」다.** 거래소가 칸을 비워 보내거나 수가 아닌 것을
 * 보냈을 때 그것을 0으로 적으면, 잔고가 있는 계좌가 화면에
 * 「사용 가능 0」으로 보인다 — 없는 것과 구분되지 않는다.
 */
export interface ExchangeBalance {
  currency:  string;
  free:      number | null;
  locked:    number | null;
  total:     number | null;
  valueUSD?: number;
  valueKRW?: number;
}

/**
 * 합계는 **양쪽을 다 읽었을 때만** 적는다.
 *
 * 한쪽이라도 못 읽었으면 합계도 모르는 것이다. `(free ?? 0) + locked`로
 * 메우면 못 읽은 쪽이 0으로 둔갑해 합계가 실제보다 작게 적힌다.
 */
export function exchangeBalanceTotal(
  free: number | null, locked: number | null,
): number | null {
  if (free == null || locked == null || !Number.isFinite(free) || !Number.isFinite(locked)) return null;
  const total = free + locked;
  return Number.isFinite(total) ? total : null;
}

/**
 * 이 줄을 목록에서 빼도 되는가.
 *
 * **확인된 0만 「비었다」이다.** 못 읽은 칸이 하나라도 있으면 빼지
 * 않는다 — 빼면 보유 중인 자산이 조용히 사라져서, 잔고가 없는 것과
 * 구분할 수 없게 된다.
 */
export function exchangeBalanceIsConfirmedEmpty(b: ExchangeBalance): boolean {
  if (b.free == null || b.locked == null || b.total == null) return false;
  return b.free <= 0 && b.locked <= 0 && b.total <= 0;
}

export function exchangePermissionLabel(
  connection: Pick<ConnectedExchange, 'exchange' | 'isPaper' | 'permissions'>,
  permission: keyof ConnectedExchange['permissions'],
): '허용' | '없음' | '미확인' {
  if (connection.permissions[permission]) return '허용';
  // Gate 연결 테스트는 현물 잔고 조회만 검증한다. 거래 권한은 별도 확인이 필요하다.
  if (permission === 'trading' && connection.exchange === 'gate' && !connection.isPaper) {
    return '미확인';
  }
  return '없음';
}

export interface ConnectPayload {
  exchange:   ExchangeId;
  apiKey:     string;
  apiSecret:  string;
  passphrase?: string;
  nickname:   string;
}

export interface TestResult {
  success: boolean;
  message: string;
  balances?: ExchangeBalance[];
  permissions?: {
    read: boolean;
    trading: boolean;
    withdrawal: boolean;
  };
  latencyMs?: number;
}
