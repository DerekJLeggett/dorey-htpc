import { affinity, fold, indexText, interpret, matcher } from './discovery';
import type { Entry } from './library-catalog';

describe('Discovery',()=>{
  it('matches accents, reordered words and typos but ranks exact titles first',()=>{
    const item = indexText('Café Royale',['Daniel Craig','Action']);
    expect(fold(' CAFÉ ')).toBe('cafe');
    expect(matcher('craig cafe')(item)).toBeGreaterThan(0);
    expect(matcher('cafe royale')(item)).toBeGreaterThan(matcher('roylae')(item));
    expect(matcher('roylae')(item)).toBeGreaterThan(0);
    expect(matcher('royale 1990')(item)).toBe(0);
    expect(matcher('xyz')(item)).toBe(0);
  });
  it('keeps genre terms while extracting duration and watch status',()=>{
    expect(interpret("Show me action movies I haven't watched under 90 minutes")).toEqual({text:'action',movie:true,unwatched:true,seconds:5400});
    expect(interpret('Under the Dome').text).toBe('Under the Dome');
  });
  it('uses evidence for reasons and leaves cold starts neutral',()=>{
    const item = {title:'Studio',genres:['Drama'],cast:['Alex'],subtitle:'ABC'} as Entry;
    const candidate = {title:'Other',genres:['Drama'],cast:['Alex'],subtitle:'BBC'};
    expect(affinity(candidate,[])).toEqual({score:0,reason:''});
    const score = (weight:number)=>affinity(candidate,[{item,weight,saved:false}]);
    expect(score(1).reason).toBe('Also starring Alex');
    expect(score(2).score).toBeGreaterThan(score(1).score);
    expect(affinity(item,[{item,weight:1,saved:true}]).reason).toBe('From your watchlist');
  });
});
