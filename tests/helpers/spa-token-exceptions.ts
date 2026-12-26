// 样式写死值的放行名单。每条按文件、选择器、属性、值精确命中一条声明；
// 命中 0 次（已过期）或超过 1 次（出现重复）都会让扫描失败。
export interface TokenException {
  file: string;
  selector: string;
  prop: string;
  value: string;
  reason: string;
}

export const tokenExceptions: TokenException[] = [
  {
    file: 'features.css',
    selector: '.msg-body iframe',
    prop: 'background',
    value: '#fff',
    reason: '邮件正文按白底排版，深色主题下也要保持白底',
  },
  {
    file: 'docs.css',
    selector: '.docs-endpoint-header::after',
    prop: 'font-size',
    value: '18px',
    reason: '文档接口标题后的展开箭头是图形符号，不是文字',
  },
];
