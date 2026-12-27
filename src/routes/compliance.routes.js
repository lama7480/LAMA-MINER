
import {Router} from 'express';
import {pool} from '../config/db.js';

const r=Router();

r.get('/countries',async(_q,s,n)=>{
  try{
    const q=await pool.query('SELECT country_code,country_name,service_status,min_age,requires_tax_disclaimer,local_notice FROM country_rules ORDER BY country_name');
    s.json({countries:q.rows});
  }catch(e){
    n(e);
  }
});

export default r;
