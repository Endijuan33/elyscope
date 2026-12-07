/**
 * Montra contract addresses on Elysium (chainId 99901), from the Montra docs.
 * Hard-coded on purpose: never resolve these from an API at runtime.
 * Verified on-chain (bytecode present) by scripts/check-chain.ts.
 */
export const MONTRA = {
  Registry: '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7',
  LaunchFactory: '0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15',
  LaunchHook: '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC',
  LaunchRouter: '0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157',
  LaunchLens: '0xb4c202910C40C3A83F6C55683460790AaEc487d4',
  PoolManager: '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1',
} as const satisfies Record<string, `0x${string}`>;

export type MontraContract = keyof typeof MONTRA;
