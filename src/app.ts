import 'express-async-errors';
import express, { Application, Request, Response } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

import { env } from './config/env';
import { morganStream } from './lib/logger';
import { globalErrorHandler } from './middleware/error.middleware';

// Route modules
import authRoutes from './modules/auth/auth.routes';
import usersRoutes from './modules/users/users.routes';
import providersRoutes from './modules/providers/providers.routes';
import servicesRoutes from './modules/services/services.routes';
import ordersRoutes from './modules/orders/orders.routes';
import paymentsRoutes from './modules/payments/payments.routes';
import emergencyRoutes from './modules/emergency/emergency.routes';
import adminRoutes from './modules/admin/admin.routes';
import addressesRoutes from './modules/addresses/addresses.routes';
import favouritesRoutes from './modules/favourites/favourites.routes';
import devicesRoutes from './modules/devices/devices.routes';
import uploadsRoutes from './modules/uploads/uploads.routes';
import deliveriesRoutes from './modules/deliveries/deliveries.routes';
import reviewsRoutes from './modules/reviews/reviews.routes';
import currencyRoutes from './modules/currency/currency.routes';
import catalogRoutes from './modules/catalog/catalog.routes';
import sellersRoutes from './modules/sellers/sellers.routes';
import offersRoutes from './modules/offers/offers.routes';
import logisticsRoutes from './modules/logistics/logistics.routes';
import marketRoutes from './modules/market/market.routes';
import walletRoutes from './modules/market/wallet.routes';
import merchantRoutes from './modules/merchant/merchant.routes';
import storeRoutes from './modules/store/store.routes';
import controlRoutes from './modules/control/control.routes';
import consoleRoutes from './modules/console/console.routes';
import workspaceRoutes from './modules/workspace/workspace.routes';
import driversRoutes from './modules/drivers/drivers.routes';
import opsRoutes from './modules/ops/ops.routes';
import returnsRoutes from './modules/ops/returns.routes';
import path from 'path';
import prisma from './lib/prisma';
import { jobsMode } from './lib/jobs';
import webRoutes from './modules/web/web.routes';
import notificationsRoutes from './modules/notifications/notifications.routes';

export function createApp(): Application {
  const app = express();

  // ── Security headers ─────────────────────────────────────
  app.use(helmet({
    contentSecurityPolicy: env.NODE_ENV === 'production',
    crossOriginEmbedderPolicy: env.NODE_ENV === 'production',
  }));

  // ── CORS ─────────────────────────────────────────────────
  const allowedOrigins = env.CORS_ORIGINS.split(',').map((o) => o.trim());
  app.use(cors({
    origin: (origin, cb) => {
      // Allow requests with no origin (mobile apps, curl, etc.)
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      cb(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-request-id', 'x-audit-reason'],
  }));

  // ── Compression ───────────────────────────────────────────
  app.use(compression());

  // ── Trust proxy (for accurate IP behind load balancer) ───
  app.set('trust proxy', 1);

  // ── Global rate limit ─────────────────────────────────────
  app.use(
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      max: env.RATE_LIMIT_MAX_REQUESTS,
      standardHeaders: true,
      legacyHeaders: false,
      message: { success: false, message: 'Too many requests, please slow down.' },
    }),
  );

  // ── HTTP logging ─────────────────────────────────────────
  app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev', { stream: morganStream }));

  // ── Cookie parser ─────────────────────────────────────────
  app.use(cookieParser());

  // ── Body parsing
  // NOTE: payments webhook route uses express.raw() internally — registered first
  app.use(`/api/${env.API_VERSION}/payments`, paymentsRoutes);

  // JSON body parser for all other routes
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // ── Swagger / OpenAPI docs ────────────────────────────────
  const swaggerSpec = swaggerJsdoc({
    definition: {
      openapi: '3.0.0',
      info: {
        title: env.APP_NAME,
        version: '1.0.0',
        description: 'Kuwana — Marketplace, ordering & emergency services API',
      },
      servers: [{ url: `/api/${env.API_VERSION}` }],
      components: {
        securitySchemes: {
          BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
      security: [{ BearerAuth: [] }],
    },
    apis: ['./src/modules/**/*.routes.ts'],
  });
  // The full API map stays private in production unless API_DOCS=true
  if (env.NODE_ENV !== 'production' || env.API_DOCS) {
    app.use(`/api/${env.API_VERSION}/docs`, swaggerUi.serve, swaggerUi.setup(swaggerSpec));
  }

  // ── Health check (Render restarts the service when this fails) ──
  app.get(`/api/${env.API_VERSION}/health`, async (_req: Request, res: Response) => {
    let database = 'ok';
    try {
      await Promise.race([
        prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
      ]);
    } catch {
      database = 'down';
    }
    const ok = database === 'ok';
    res.status(ok ? 200 : 503).json({
      success: ok,
      service: env.APP_NAME,
      version: '1.0.0',
      environment: env.NODE_ENV,
      database,
      // Optional: without Redis, jobs fall back to in-process timers
      jobs: jobsMode(),
      timestamp: new Date().toISOString(),
    });
  });

  // Public pages: privacy policy, terms, account deletion, password reset
  app.use(webRoutes);

  // ── API Routes ────────────────────────────────────────────
  const base = `/api/${env.API_VERSION}`;
  app.use(`${base}/auth`, authRoutes);
  app.use(`${base}/users`, usersRoutes);
  app.use(`${base}/providers`, providersRoutes);
  app.use(`${base}/services`, servicesRoutes);
  app.use(`${base}/orders`, ordersRoutes);
  // payments already mounted above (raw body first)
  app.use(`${base}/emergency`, emergencyRoutes);
  app.use(`${base}/admin`, adminRoutes);
  app.use(`${base}/addresses`, addressesRoutes);
  app.use(`${base}/favourites`, favouritesRoutes);
  app.use(`${base}/devices`, devicesRoutes);
  app.use(`${base}/uploads`, uploadsRoutes);
  app.use(`${base}/deliveries`, deliveriesRoutes);
  app.use(`${base}/reviews`, reviewsRoutes);

  // Marketplace
  app.use(`${base}/currency`, currencyRoutes);
  app.use(`${base}/catalog`, catalogRoutes);
  app.use(`${base}/sellers`, sellersRoutes);
  app.use(`${base}/offers`, offersRoutes);
  app.use(`${base}/logistics`, logisticsRoutes);
  app.use(`${base}/market`, marketRoutes);
  app.use(`${base}/wallet`, walletRoutes);
  app.use(`${base}/merchant`, merchantRoutes);
  app.use(`${base}/store`, storeRoutes);
  app.use(`${base}/drivers`, driversRoutes);
  app.use(`${base}/control`, controlRoutes);
  app.use(`${base}/console`, consoleRoutes);
  app.use(`${base}/workspace`, workspaceRoutes);
  app.use(`${base}/ops`, opsRoutes);
  app.use(`${base}/returns`, returnsRoutes);
  app.use(`${base}/notifications`, notificationsRoutes);

  // Locally stored uploads (STORAGE_DRIVER=local)
  if (env.STORAGE_DRIVER === 'local') {
    app.use('/uploads', express.static(path.resolve(env.UPLOAD_DIR), {
      maxAge: '30d',
      immutable: true,
      setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'),
    }));
  }

  // ── 404 handler ───────────────────────────────────────────
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ success: false, message: 'Route not found' });
  });

  // ── Global error handler ──────────────────────────────────
  app.use(globalErrorHandler);

  return app;
}
