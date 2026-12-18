import {readScoreboard} from '@/lib/scoreboard';
import {json,statusOf} from '@/lib/http';

export async function GET(){
 try{return json(await readScoreboard());}
 catch(error){console.error('[scoreboard:read] request failed',error instanceof Error?error.message.slice(0,240):'unknown');return json({error:'تعذّر تحميل سجل النتائج؛ حاول مجددًا'},statusOf(error,503));}
}
