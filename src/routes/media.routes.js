
import {Router} from 'express';
import {pool} from '../config/db.js';
import {requireAuth} from '../middleware/auth.js';

const r=Router();

r.get('/',requireAuth,async(req,res,next)=>{
  try{
    const q=await pool.query(
      `SELECT id,media_type,title,description,country_code,language,stream_or_embed_url,thumbnail_url,min_duration_seconds,reward_sats
       FROM media_items
       WHERE is_enabled=true AND (country_code IS NULL OR country_code=$1)
       ORDER BY sort_order,created_at DESC`,
      [req.user.country_code]
    );
    res.json({items:q.rows});
  }catch(e){
    next(e);
  }
});

export default r;
