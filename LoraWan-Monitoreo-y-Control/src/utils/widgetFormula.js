/**
 * Normaliza y evalúa expresiones aritméticas sencillas para widgets.
 * Placeholder: `Valor` o `(Valor)` (insensible a mayúsculas) → valor de telemetría.
 * También admite el nombre del campo (`distance/1000`) y fórmulas solo con constantes,
 * p. ej. `(127*10*5)/1000`.
 * Acepta `×` / `÷` y un `=` final opcional.
 */

/** Nombre suelto (`distance`, `Valor` ya sustituido). No toca el exponente de `1e-3`. */
const FIELD_IDENT_RE = /(?<![A-Za-z0-9_.])[A-Za-z_][A-Za-z0-9_]*/;

function normalizeExpression(expression) {
  if (expression == null || typeof expression !== 'string') return '';
  let expr = expression.trim();
  expr = expr.replace(/\s*=\s*$/g, '');
  expr = expr.replace(/\u00d7/g, '*').replace(/×/g, '*').replace(/\u00f7/g, '/').replace(/÷/g, '/');
  expr = expr.replace(/\u2212/g, '-');
  return expr.trim();
}

function substituteValor(expr, rawValue) {
  const literal = String(Number(rawValue));
  let out = expr.replace(/\(\s*[Vv]alor\s*\)/g, literal);
  out = out.replace(/\b[Vv]alor\b/g, literal);
  return out;
}

function hasValorPlaceholder(expr) {
  return /\b[Vv]alor\b|\(\s*[Vv]alor\s*\)/.test(expr);
}

/** Si la expresión no menciona Valor pero empieza como «/10» o «*2», se asume el operando izquierdo es la telemetría. */
function injectImplicitValor(expr0) {
  const e = expr0.trim();
  if (!e) return e;
  if (hasValorPlaceholder(e)) return e;
  if (/^[*/+]/.test(e)) return `(Valor)${e}`;
  if (/^-/.test(e)) {
    const rest = e.slice(1).trimStart();
    if (rest && (/^[\d.(]/.test(rest) || FIELD_IDENT_RE.test(rest))) return e;
    return `(Valor)${e}`;
  }
  return e;
}

function expressionHasFieldIdentifier(expr) {
  return FIELD_IDENT_RE.test(expr);
}

/** Cualquier nombre (el campo elegido, un alias, etc.) es el único operando: la telemetría de entrada. */
function substituteFieldIdentifiers(expr, rawValue) {
  const literal = String(Number(rawValue));
  const token = /[eE]/.test(literal) || literal.startsWith('-') ? `(${literal})` : literal;
  return expr.replace(new RegExp(FIELD_IDENT_RE.source, 'g'), token);
}

function isSafeNumericExpression(expr) {
  const compact = expr.replace(/\s/g, '');
  return /^[0-9+\-*/.eE()]+$/.test(compact);
}

/**
 * Evalúa números y + − * / ( ) ya sustituidos.
 * No usa `eval` ni `new Function`: la CSP de producción (`script-src 'self'`) los bloquea y la fórmula devolvía null.
 */
function evalSafeArithmetic(expr) {
  const s = String(expr || '').replace(/\s/g, '');
  if (!s || !isSafeNumericExpression(s)) return null;
  let i = 0;

  function parseExpr() {
    let left = parseTerm();
    if (left == null) return null;
    while (s[i] === '+' || s[i] === '-') {
      const op = s[i];
      i += 1;
      const right = parseTerm();
      if (right == null) return null;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm() {
    let left = parseFactor();
    if (left == null) return null;
    while (s[i] === '*' || s[i] === '/') {
      const op = s[i];
      i += 1;
      const right = parseFactor();
      if (right == null) return null;
      if (op === '/') {
        if (right === 0) return null;
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  }

  function parseFactor() {
    if (s[i] === '+') {
      i += 1;
      return parseFactor();
    }
    if (s[i] === '-') {
      i += 1;
      const v = parseFactor();
      return v == null ? null : -v;
    }
    if (s[i] === '(') {
      i += 1;
      const v = parseExpr();
      if (v == null || s[i] !== ')') return null;
      i += 1;
      return v;
    }
    return parseNumber();
  }

  function parseNumber() {
    const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    const n = Number(m[0]);
    return Number.isFinite(n) ? n : null;
  }

  const out = parseExpr();
  if (out == null || i !== s.length || !Number.isFinite(out)) return null;
  return out;
}

/**
 * @param {number | null | undefined} rawValue Valor de entrada cuando la fórmula usa `Valor`; puede ser null si la expresión es solo constantes.
 * @param {string} expression
 * @returns {number | null}
 */
export function applyWidgetFormula(rawValue, expression) {
  let expr0 = normalizeExpression(expression);
  if (!expr0) return null;
  if (!hasValorPlaceholder(expr0)) {
    expr0 = injectImplicitValor(expr0);
  }
  const needsInput = hasValorPlaceholder(expr0) || expressionHasFieldIdentifier(expr0);
  if (needsInput) {
    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return null;
  }
  let expr = hasValorPlaceholder(expr0) ? substituteValor(expr0, rawValue) : expr0;
  if (expressionHasFieldIdentifier(expr)) expr = substituteFieldIdentifiers(expr, rawValue);
  const spaced = expr.replace(/\s+/g, ' ').trim();
  if (!spaced) return null;
  return evalSafeArithmetic(spaced);
}

/**
 * Aplica la fórmula del widget si está activa; si falla o no hay expresión, devuelve `rawNumber`.
 * @param {Record<string, unknown> | null | undefined} cfg
 * @param {number | null | undefined} rawNumber
 * @returns {number | null | undefined}
 */
export function transformWidgetNumeric(cfg, rawNumber) {
  const ex = String(cfg?.data?.formulaExpression ?? '').trim();
  if (!cfg?.data?.formulaEnabled || !ex) return rawNumber;
  const out = applyWidgetFormula(rawNumber, ex);
  if (out != null && Number.isFinite(out)) return out;
  return rawNumber;
}
