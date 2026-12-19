import express from 'express';
import { leaderboardView } from '../ranking.js';

const router = express.Router();

// Public leaderboard for the mini-app: top players + your own rank + prize table.
router.get('/', (req, res) => {
  const mode = ['referrals', 'friends'].includes(req.query.mode) ? req.query.mode : 'production';
  res.json(leaderboardView(req.telegramId, 50, mode));
});

export default router;
