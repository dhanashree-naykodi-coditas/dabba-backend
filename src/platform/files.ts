import { checkAccess } from '../m1/access.js';
import { Refused, type Ctx } from '../m1/context.js';

/** Local stand-in for file storage (DEC-046). Images only, small, kept in the database. The reference ("file:<id>") is what other modules store. */
const TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export async function saveFile(ctx: Ctx, owner: string, contentType: string, base64: string) {
  if (!TYPES.includes(contentType)) throw new Refused('file_type_not_allowed');
  const data = Buffer.from(base64 ?? '', 'base64');
  if (data.length === 0) throw new Refused('file_empty');
  if (data.length > MAX_FILE_BYTES) throw new Refused('file_too_large');
  const id = (await ctx.db.query(`insert into platform.file(owner,content_type,size,data,created_at) values ($1,$2,$3,$4,$5) returning id`, [owner, contentType, data.length, data, ctx.clock.now()])).rows[0].id as string;
  return { ref: `file:${id}` };
}

/** The owner reads her own file; operations (with the lead and administrator) read files customers attach to reports. Nobody else. */
export async function readFile(ctx: Ctx, viewer: string, ref: string) {
  const m = /^file:([0-9a-f-]{36})$/.exec(ref);
  const row = m ? (await ctx.db.query(`select owner, content_type, data from platform.file where id=$1`, [m[1]])).rows[0] : null;
  if (!row) throw new Refused('not_found');
  if (row.owner !== viewer && !(await checkAccess(ctx, viewer, 'view', 'uploaded_file')).allow) throw new Refused('not_authorised');
  return { contentType: row.content_type as string, data: (row.data as Buffer).toString('base64') };
}

/** True only when every reference is a file this person uploaded. */
export async function ownsFiles(ctx: Ctx, owner: string, refs: string[]) {
  if (refs.length === 0) return true;
  const ids = refs.map((r) => /^file:([0-9a-f-]{36})$/.exec(r)?.[1]);
  if (ids.some((i) => !i)) return false;
  const n = (await ctx.db.query(`select count(*)::int n from platform.file where owner=$1 and id = any($2::uuid[])`, [owner, ids])).rows[0].n as number;
  return n === new Set(ids).size;
}
