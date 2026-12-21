import assert from 'node:assert/strict';
import test from 'node:test';
import {compareRatings,displayScore,ratingStatusForCoverage,ratingStatusOf} from '../../.test-build/rating-status.mjs';

test('coverage thresholds decide between full, partial and no score',()=>{
 assert.deepEqual([100,80,79.99,60,59.99,0,Number.NaN].map(ratingStatusForCoverage),['rated','rated','partial','partial','insufficient','insufficient','insufficient']);
});
test('a listing without a rating never displays zero',()=>{
 assert.equal(displayScore({score:0,ratingStatus:'insufficient'}),null);
 assert.equal(displayScore({score:0,ratingStatus:'not-rated'}),null);
 assert.equal(displayScore({score:0,ratingStatus:'rated'}),0);
 assert.equal(displayScore({score:61.25,ratingStatus:'partial'}),61.25);
});
test('evaluations saved before the contract keep their score',()=>{
 assert.equal(ratingStatusOf({score:42}),'rated');assert.equal(displayScore({score:42}),42);
});
test('partial ratings sort after full ones even with a higher score',()=>{
 const rows=[['D','not-rated',0],['C','insufficient',0],['B','partial',95],['A2','rated',40],['A1','rated',40],['A0','rated',70]].map(([symbol,ratingStatus,score])=>({symbol,evaluation:{ratingStatus,score}}));
 assert.deepEqual(rows.sort(compareRatings).map(row=>row.symbol),['A0','A1','A2','B','C','D']);
});
