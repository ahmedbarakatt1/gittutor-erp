import { mergeConfig } from 'vitest/config';
import instrumented from './financial.config';

export default mergeConfig(instrumented, {
  test: { include: ['tools/evidence/p0-recovery.test.ts', 'tools/evidence/p0-seed.test.ts'] },
});
