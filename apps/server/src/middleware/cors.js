// 浏览器与 API 同源部署。预检只结束请求，不声明允许任何跨域来源或凭据。
export function cors() {
  return (req, res, next) => {
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  };
}

export default cors;
