export interface ProviderPauseState {
  smsPaused: boolean;
  emailPaused: boolean;
  reason: string | null;
  updatedAt: string | null;
  updatedByAdminId: string | null;
}

const state: ProviderPauseState = {
  smsPaused: false,
  emailPaused: false,
  reason: null,
  updatedAt: null,
  updatedByAdminId: null,
};

export function getProviderPauseState(): ProviderPauseState {
  return { ...state };
}

export function setProviderPauseState(input: {
  smsPaused?: boolean;
  emailPaused?: boolean;
  reason?: string | null;
  adminId?: string | null;
}): ProviderPauseState {
  if (typeof input.smsPaused === 'boolean') state.smsPaused = input.smsPaused;
  if (typeof input.emailPaused === 'boolean') state.emailPaused = input.emailPaused;
  if (input.reason !== undefined) state.reason = input.reason || null;
  state.updatedAt = new Date().toISOString();
  state.updatedByAdminId = input.adminId ?? null;
  return getProviderPauseState();
}
