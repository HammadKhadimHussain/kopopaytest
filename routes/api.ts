import express, { Router } from 'express';
import { PaymentController } from '../controllers/PaymentController';
import { WalletController } from '../controllers/WalletController';

const bodyLimit = '256kb';
const wallets = new WalletController();
const payments = new PaymentController();

export const webhookRouter = Router();
webhookRouter.post(
  '/webhooks/provider',
  express.raw({ type: 'application/json', limit: bodyLimit }),
  payments.webhook,
);

export const apiRouter = Router();
apiRouter.get('/wallets/:userId', wallets.show);
apiRouter.post('/transfers', wallets.createTransfer);
apiRouter.post('/topups', payments.createTopup);
apiRouter.post('/reconciliation', payments.reconcile);
