import { handleApiRequest } from '../server/api.js';

export default async function handler(req, res) {
  const url = new URL(req.url || '/api', `https://${req.headers.host || 'dressx.vercel.app'}`);
  if (url.searchParams.has('__api_path')) {
    const apiPath = String(url.searchParams.get('__api_path') || '').replace(/^\/+/, '');
    url.searchParams.delete('__api_path');
    url.pathname = apiPath ? `/api/${apiPath}` : '/api';
  }
  await handleApiRequest(req, res, url);
}
