import { describe, expect, it } from 'vitest';
import {
  getMonthlyLimitForPlan,
  PLAN_CATALOG,
  PLAN_LIMITS,
} from './planConfig.js';

describe('planConfig', () => {
  it('defines INDIVIDUAL plan at £10 with 10 monthly messages alongside existing tiers', () => {
    expect(PLAN_LIMITS).toEqual({
      INDIVIDUAL: 10,
      STARTER: 100,
      PRO: 1000,
      AGENCY: 5000,
    });
    expect(getMonthlyLimitForPlan('INDIVIDUAL')).toBe(10);
    expect(PLAN_CATALOG.INDIVIDUAL).toEqual({
      plan: 'INDIVIDUAL',
      label: 'Individual',
      priceGbp: 10,
      monthlyLimit: 10,
    });
  });
});