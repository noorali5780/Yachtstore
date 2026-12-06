import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { expireStaleCheckoutHolds } from './modules/payments/checkout.service.js';
import { OfficialStripeGateway } from './modules/payments/stripe.service.js';

async function main() {
  const env = loadEnv();
  const stripeGateway = new OfficialStripeGateway(env);
  const app = await buildApp({ env, stripeGateway });

  // Periodically release expired checkout reservation holds so abandoned checkouts never block yachts
  const holdSweepInterval = setInterval(() => {
    void expireStaleCheckoutHolds(app.prisma, stripeGateway, { logger: app.log }).catch((err) => {
      app.log.warn({ err: err instanceof Error ? err.message : 'sweep_err' }, 'Hold sweeper warning');
    });
  }, 60_000);
  holdSweepInterval.unref();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(holdSweepInterval);
    app.log.info({ signal }, 'Graceful shutdown initiated');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: env.PORT, host: env.HOST });
}

main().catch((err) => {
  console.error('Fatal startup error:', err instanceof Error ? err.message : 'Unknown error');
  process.exit(1);
});
