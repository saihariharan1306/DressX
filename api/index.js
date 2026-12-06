
import { handleApiRequest } from '../server/api.js';

export default async function handler(req, res) {
  try {
    const url = new URL(
      req.url || '/',
      `https://${req.headers.host || 'dressx.vercel.app'}`
    );

    const apiPath = url.searchParams.get('__api_path');

    if (apiPath !== null) {
      url.pathname = `/api/${apiPath.replace(/^\/+/, '')}`;
      url.searchParams.delete('__api_path');
    }

    await handleApiRequest(req, res, url);
  } catch (error) {
    console.error(error);
    res.statusCode = 500;
    res.end(JSON.stringify({ message: 'Internal server error' }));
  }
}
