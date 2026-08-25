import { crc32c } from './crc32c.js';

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/build-corpus') {
      return new Response("Not Found", { status: 404 });
    }

    let bodyText;
    try {
      bodyText = await request.text();
    } catch (e) {
      return new Response(JSON.stringify({ error: "INVALID_INPUT" }), { status: 400, headers: { 'content-type': 'application/json' } });
    }

    let data;
    try {
      data = JSON.parse(bodyText);
    } catch (e) {
      return new Response(JSON.stringify({ error: "INVALID_INPUT" }), { status: 400, headers: { 'content-type': 'application/json' } });
    }

    if (!data || typeof data !== 'object' || !data.policy || !Array.isArray(data.objects)) {
      return new Response(JSON.stringify({ error: "INVALID_INPUT" }), { status: 400, headers: { 'content-type': 'application/json' } });
    }

    return handleBuildCorpus(data);
  }
};

function utf8Compare(a, b) {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const len = Math.min(aBytes.length, bBytes.length);
  for (let i = 0; i < len; i++) {
    if (aBytes[i] !== bBytes[i]) return aBytes[i] - bBytes[i];
  }
  return aBytes.length - bBytes.length;
}

function isValidCalendar(y, m, d, H, M, S) {
   const yy = parseInt(y, 10), mm = parseInt(m, 10), dd = parseInt(d, 10);
   const hh = parseInt(H, 10), mins = parseInt(M, 10), ss = parseInt(S, 10);
   if (mm < 1 || mm > 12) return false;
   if (hh > 23 || mins > 59 || ss > 59) return false;
   const daysInMonth = [31, (yy % 4 === 0 && (yy % 100 !== 0 || yy % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
   if (dd < 1 || dd > daysInMonth[mm - 1]) return false;
   return true;
}

function canonicalizeText(str) {
  return str.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

async function getDigest(str) {
    if (str === '') {
        const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(0));
        return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function handleBuildCorpus(data) {
    const rejectedObjects = [];
    const lineage = [];
    const allRows = [];

    // Process Objects
    for (const obj of data.objects) {
        const objCodes = new Set();
        let uriString = null;
        
        if (typeof obj.uri === 'string') {
            uriString = obj.uri;
            if (obj.uri !== 'gs://bucket/object') objCodes.add('URI_INVALID');
        } else {
            objCodes.add('URI_INVALID');
        }
        
        if (typeof obj.generation !== 'string' || !/^\d+$/.test(obj.generation) ||
            typeof obj.fetchedGeneration !== 'string' || !/^\d+$/.test(obj.fetchedGeneration)) {
            objCodes.add('GENERATION_INVALID');
        } else if (obj.generation !== obj.fetchedGeneration) {
            objCodes.add('GENERATION_MISMATCH');
        }
        
        let validCrc = false;
        if (typeof obj.crc32c !== 'string' || !/^[0-9a-f]{8}$/.test(obj.crc32c)) {
            objCodes.add('CRC32C_INVALID');
        } else {
            validCrc = true;
        }
        
        let validContent = false;
        if (typeof obj.content !== 'string' || obj.schemaId !== 'training-v1') {
            objCodes.add('SCHEMA_INVALID');
        } else {
            validContent = true;
            if (validCrc) {
                const computedCrc = crc32c(new TextEncoder().encode(obj.content));
                if (computedCrc !== obj.crc32c) {
                    objCodes.add('CRC32C_MISMATCH');
                }
            }
        }
        
        let parsedRows = [];
        if (validContent) {
            const lines = obj.content.split('\n');
            let hasNonBlank = false;
            for (const line of lines) {
                if (line.trim() === '') continue;
                hasNonBlank = true;
                let parsed;
                try {
                    parsed = JSON.parse(line);
                } catch(e) {
                    objCodes.add('JSONL_INVALID');
                    continue;
                }
                if (!parsed || typeof parsed !== 'object') {
                    objCodes.add('SCHEMA_INVALID');
                    continue;
                }
                
                const keys = Object.keys(parsed);
                if (keys.length !== 5 || !keys.includes('id') || !keys.includes('entity') || !keys.includes('eventTime') || !keys.includes('revision') || !keys.includes('text')) {
                    objCodes.add('SCHEMA_INVALID');
                    continue;
                }
                if (typeof parsed.id !== 'string' || typeof parsed.entity !== 'string' || typeof parsed.eventTime !== 'string' || typeof parsed.text !== 'string') {
                    objCodes.add('SCHEMA_INVALID');
                    continue;
                }
                if (typeof parsed.revision !== 'number' || !Number.isSafeInteger(parsed.revision) || parsed.revision < 0) {
                    objCodes.add('SCHEMA_INVALID');
                    continue;
                }
                
                const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/.exec(parsed.eventTime);
                if (!match) {
                    objCodes.add('SCHEMA_INVALID');
                    continue;
                }
                const [, y, m, d, H, M, S, frac, tz, tzH, tzM] = match;
                if (!isValidCalendar(y, m, d, H, M, S)) {
                    objCodes.add('SCHEMA_INVALID');
                    continue;
                }
                if (tz !== 'Z') {
                    const hh = parseInt(tzH, 10), mm = parseInt(tzM, 10);
                    if (hh > 14 || (hh === 14 && mm !== 0) || mm > 59) {
                        objCodes.add('SCHEMA_INVALID');
                        continue;
                    }
                }
                const dateObj = new Date(parsed.eventTime);
                if (isNaN(dateObj.getTime())) {
                    objCodes.add('SCHEMA_INVALID');
                    continue;
                }
                
                parsed.entity = canonicalizeText(parsed.entity);
                parsed.text = canonicalizeText(parsed.text);
                parsed.eventTime = dateObj.toISOString();
                parsedRows.push(parsed);
            }
            
            if (!hasNonBlank && lines.length > 0) {
                // Wait, if content is empty string, length is 1, trim is ''. hasNonBlank = false.
                objCodes.add('SCHEMA_INVALID');
            }
        }
        
        if (objCodes.size > 0) {
            const codes = Array.from(objCodes).sort(utf8Compare);
            rejectedObjects.push({ uri: uriString, reasonCodes: codes });
        } else {
            lineage.push({
                uri: obj.uri,
                generation: obj.generation,
                crc32c: obj.crc32c,
                schemaId: obj.schemaId
            });
            for (const r of parsedRows) {
                allRows.push(r);
            }
        }
    }

    // Deduplication
    const retainedRowsMap = new Map();
    const rejectedRowsRaw = [];

    for (const row of allRows) {
        const tuple = JSON.stringify([row.entity, row.eventTime, row.text]);
        if (retainedRowsMap.has(tuple)) {
            const existing = retainedRowsMap.get(tuple);
            if (row.revision > existing.revision) {
                rejectedRowsRaw.push({ id: existing.id, reasonCodes: ['DUPLICATE'] });
                retainedRowsMap.set(tuple, row);
            } else if (row.revision === existing.revision) {
                if (utf8Compare(row.id, existing.id) < 0) {
                    rejectedRowsRaw.push({ id: existing.id, reasonCodes: ['DUPLICATE'] });
                    retainedRowsMap.set(tuple, row);
                } else {
                    rejectedRowsRaw.push({ id: row.id, reasonCodes: ['DUPLICATE'] });
                }
            } else {
                rejectedRowsRaw.push({ id: row.id, reasonCodes: ['DUPLICATE'] });
            }
        } else {
            retainedRowsMap.set(tuple, row);
        }
    }
    let retainedRows = Array.from(retainedRowsMap.values());

    // Policy Validation
    let policyValid = false;
    let minTimeNormalized = null;
    let maxTimeNormalized = null;

    if (data.policy && typeof data.policy === 'object') {
        const p = data.policy;
        if (typeof p.minTime === 'string' && typeof p.maxTime === 'string' && typeof p.contaminationThreshold === 'number' && isFinite(p.contaminationThreshold) && p.contaminationThreshold >= 0 && p.contaminationThreshold <= 1) {
            const minMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/.exec(p.minTime);
            const maxMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/.exec(p.maxTime);
            
            if (minMatch && maxMatch) {
                if (isValidCalendar(...minMatch.slice(1, 7)) && isValidCalendar(...maxMatch.slice(1, 7))) {
                    let minTzValid = true, maxTzValid = true;
                    if (minMatch[8] !== 'Z') {
                        const hh = parseInt(minMatch[9], 10), mm = parseInt(minMatch[10], 10);
                        if (hh > 14 || (hh === 14 && mm !== 0) || mm > 59) minTzValid = false;
                    }
                    if (maxMatch[8] !== 'Z') {
                        const hh = parseInt(maxMatch[9], 10), mm = parseInt(maxMatch[10], 10);
                        if (hh > 14 || (hh === 14 && mm !== 0) || mm > 59) maxTzValid = false;
                    }
                    
                    if (minTzValid && maxTzValid) {
                        const dMin = new Date(p.minTime);
                        const dMax = new Date(p.maxTime);
                        if (!isNaN(dMin.getTime()) && !isNaN(dMax.getTime())) {
                            minTimeNormalized = dMin.toISOString();
                            maxTimeNormalized = dMax.toISOString();
                            policyValid = true;
                        }
                    }
                }
            }
        }
    }

    if (!policyValid) {
        for (const r of retainedRows) {
            rejectedRowsRaw.push({ id: r.id, reasonCodes: ['POLICY_INVALID'] });
        }
        retainedRows = [];
    } else {
        const nextRetained = [];
        for (const r of retainedRows) {
            if (r.eventTime < minTimeNormalized || r.eventTime > maxTimeNormalized) {
                rejectedRowsRaw.push({ id: r.id, reasonCodes: ['OUT_OF_WINDOW'] });
            } else {
                nextRetained.push(r);
            }
        }
        retainedRows = nextRetained;
    }

    // Splitting & Contamination
    const splits = { train: [], validation: [], test: [] };

    for (const r of retainedRows) {
        const enc = new TextEncoder().encode(r.entity);
        const hash = await crypto.subtle.digest('SHA-256', enc);
        const firstByte = new Uint8Array(hash)[0];
        r._bucket = firstByte % 10;
        r._tokens = new Set((r.text.match(/[\p{L}\p{N}]+/gu) || [])); 
    }

    const trainRows = retainedRows.filter(r => r._bucket >= 0 && r._bucket <= 5);
    const valTestRows = retainedRows.filter(r => r._bucket >= 6 && r._bucket <= 9);

    for (const r of trainRows) {
        splits.train.push(r);
    }

    for (const r of valTestRows) {
        let contaminated = false;
        for (const tr of trainRows) {
            const A = r._tokens;
            const B = tr._tokens;
            if (A.size === 0 && B.size === 0) {
                if (1 >= data.policy.contaminationThreshold) {
                    contaminated = true;
                    break;
                }
            } else {
                let intersection = 0;
                for (const item of A) {
                    if (B.has(item)) intersection++;
                }
                const union = A.size + B.size - intersection;
                const sim = intersection / union;
                if (sim >= data.policy.contaminationThreshold) {
                    contaminated = true;
                    break;
                }
            }
        }
        
        if (contaminated) {
            rejectedRowsRaw.push({ id: r.id, reasonCodes: ['TRAIN_CONTAMINATION'] });
        } else {
            if (r._bucket >= 6 && r._bucket <= 7) splits.validation.push(r);
            else splits.test.push(r);
        }
    }

    // Sort and Serialize Splits
    function prepareSplit(arr) {
        const cleanArr = arr.map(r => ({id: r.id, entity: r.entity, eventTime: r.eventTime, revision: r.revision, text: r.text}));
        cleanArr.sort((a, b) => {
            const idCmp = utf8Compare(a.id, b.id);
            if (idCmp !== 0) return idCmp;
            const jsonA = JSON.stringify(a);
            const jsonB = JSON.stringify(b);
            return utf8Compare(jsonA, jsonB);
        });
        return cleanArr;
    }

    const finalTrain = prepareSplit(splits.train);
    const finalVal = prepareSplit(splits.validation);
    const finalTest = prepareSplit(splits.test);

    let trainStr = finalTrain.map(r => JSON.stringify(r)).join('\n');
    if (trainStr !== '') trainStr += '\n';
    
    let valStr = finalVal.map(r => JSON.stringify(r)).join('\n');
    if (valStr !== '') valStr += '\n';
    
    let testStr = finalTest.map(r => JSON.stringify(r)).join('\n');
    if (testStr !== '') testStr += '\n';

    const digests = {
        train: await getDigest(trainStr),
        validation: await getDigest(valStr),
        test: await getDigest(testStr)
    };

    // Sort Lineage
    lineage.sort((a, b) => {
        const uriCmp = utf8Compare(a.uri, b.uri);
        if (uriCmp !== 0) return uriCmp;
        return utf8Compare(JSON.stringify(a), JSON.stringify(b));
    });

    // Merge and Sort Rejected Rows
    const mergedRejectedRows = new Map();
    for (const r of rejectedRowsRaw) {
        if (mergedRejectedRows.has(r.id)) {
            r.reasonCodes.forEach(c => mergedRejectedRows.get(r.id).add(c));
        } else {
            mergedRejectedRows.set(r.id, new Set(r.reasonCodes));
        }
    }
    const finalRejectedRows = Array.from(mergedRejectedRows.entries()).map(([id, codes]) => ({
        id: id,
        reasonCodes: Array.from(codes).sort(utf8Compare)
    }));
    finalRejectedRows.sort((a, b) => {
        const idCmp = utf8Compare(a.id, b.id);
        if (idCmp !== 0) return idCmp;
        return utf8Compare(JSON.stringify(a), JSON.stringify(b));
    });

    // Sort Rejected Objects
    rejectedObjects.sort((a, b) => {
        const strA = a.uri === null ? "" : String(a.uri);
        const strB = b.uri === null ? "" : String(b.uri);
        const uriCmp = utf8Compare(strA, strB);
        if (uriCmp !== 0) return uriCmp;
        return utf8Compare(JSON.stringify(a), JSON.stringify(b));
    });

    const responseObj = {
        splits: { train: finalTrain, validation: finalVal, test: finalTest },
        rejectedObjects: rejectedObjects,
        rejectedRows: finalRejectedRows,
        digests: digests,
        lineage: lineage
    };

    return new Response(JSON.stringify(responseObj), { status: 200, headers: { 'content-type': 'application/json' } });
}
