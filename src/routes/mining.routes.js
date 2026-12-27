
import {Router} from 'express';
import {pool} from '../config/db.js';
import {requireAuth} from '../middleware/auth.js';

const r=Router();

r.get('/btc-price',async(_q,s)=>{
  try{
    const x=await fetch('https://mempool.space/api/v1/prices');
    if(!x.ok)throw Error();
    const d=await x.json();
    s.json({usd:d.USD});
  }catch{
    s.status(503).json({error:'BTC price unavailable'});
  }
});

r.get('/status',requireAuth,async(req,res,next)=>{
  try{
    const q=await pool.query(
      'SELECT mining_active,mining_started_at,last_mining_claim_at,ad_scale_count,balance_sats FROM users WHERE id=$1',
      [req.user.id]
    );
    res.json(q.rows[0]);
  }catch(e){next(e);}
});

r.post('/start',requireAuth,async(req,res,next)=>{
  try{
    const q=await pool.query(
      'UPDATE users SET mining_active=true,mining_started_at=COALESCE(mining_started_at,NOW()),updated_at=NOW() WHERE id=$1 RETURNING mining_active,mining_started_at',
      [req.user.id]
    );
    res.json(q.rows[0]);
  }catch(e){next(e);}
});

r.post('/stop',requireAuth,async(req,res,next)=>{
  try{
    await pool.query(
      'UPDATE users SET mining_active=false,updated_at=NOW() WHERE id=$1',
      [req.user.id]
    );
    res.json({miningActive:false});
  }catch(e){next(e);}
});

export default r;
