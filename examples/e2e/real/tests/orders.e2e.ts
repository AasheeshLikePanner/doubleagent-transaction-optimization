/**
 * Runs under the real e2e runner: `npx e2e run examples/e2e/real/tests/orders.e2e.ts --config examples/e2e/real/e2e.config.mjs`
 *
 * The route is identical on every run. Only the backend amount differs. If the real
 * pipeline detects that, this test fails when the app holds a different amount.
 */
import { describe, test } from '@e2e-dev/web';
import { expect } from 'e2e';

describe('orders', () => {
  test('the order total the backend holds is on screen', async ({ app, screen }) => {
    await app.open('/orders/o1');
    await expect(screen.getByRole('status')).toContainText(`$${process.env.EXPECTED_AMOUNT}.00`);
  });
});
