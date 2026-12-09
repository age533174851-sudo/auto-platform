// 포트폴리오 「자산 비중」 도넛이 **빈 고리로 그려지지 않는지** 본다.
//
// 무엇이 고장이었나
// ────────────────
// `PortfolioPage`는 `<DonutChart data={…} thickness={20}/>`로 불렀는데,
// `SharedUI`의 `DonutChart`는 `slices`(각 조각의 `pct`)만 읽는다. 그래서
// `slices`가 `undefined` → `[]`가 되어 조각이 하나도 그려지지 않았다.
// 옆의 범례에는 비중 %가 적혀 있는데 도넛은 비어 있는 상태다.
//
// tsc는 이걸 이미 오류로 셌지만 기준선(52건) 안에 묻혀 있었다. 기준선은
// "늘지 않게"만 보므로, 묻힌 오류는 아무도 다시 보지 않는다. 그래서 이
// 계약만 따로 센다 — 앱 파일을 복제하지 않고 **두 파일의 AST를 직접** 읽는다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

function parse(rel) {
  const path = new URL(`../${rel}`, import.meta.url);
  return ts.createSourceFile(rel, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

/** `DonutChart`가 받는 prop 이름과 필수 여부, `slices` 원소의 필수 키 */
function donutContract() {
  const sf = parse('src/components/pages/SharedUI.tsx');
  let fn = null;
  walk(sf, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'DonutChart') fn = n;
  });
  assert.ok(fn, 'SharedUI.tsx에서 DonutChart를 찾지 못했습니다');
  const typeNode = fn.parameters[0]?.type;
  assert.ok(typeNode && ts.isTypeLiteralNode(typeNode), 'DonutChart props 타입이 리터럴이 아닙니다');
  const props = new Map();
  let sliceKeys = [];
  for (const m of typeNode.members) {
    if (!ts.isPropertySignature(m)) continue;
    const name = m.name.getText(sf);
    props.set(name, { required: !m.questionToken });
    if (name === 'slices' && m.type && ts.isArrayTypeNode(m.type) && ts.isTypeLiteralNode(m.type.elementType)) {
      sliceKeys = m.type.elementType.members
        .filter((x) => ts.isPropertySignature(x) && !x.questionToken)
        .map((x) => x.name.getText(sf));
    }
  }
  return { props, sliceKeys };
}

/** `PortfolioPage`의 모든 `<DonutChart …/>` 호출 */
function portfolioCalls() {
  const sf = parse('src/components/pages/PortfolioPage.tsx');
  const calls = [];
  walk(sf, (n) => {
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText(sf) === 'DonutChart') {
      calls.push({ sf, attrs: n.attributes.properties.filter(ts.isJsxAttribute) });
    }
  });
  return calls;
}

test('PortfolioPage는 DonutChart를 실제로 부른다 (배선)', () => {
  assert.ok(portfolioCalls().length >= 1, 'PortfolioPage에서 <DonutChart>를 찾지 못했습니다');
});

test('PortfolioPage가 넘기는 prop은 모두 DonutChart가 읽는 prop이다', () => {
  const { props } = donutContract();
  for (const { sf, attrs } of portfolioCalls()) {
    for (const a of attrs) {
      const name = a.name.getText(sf);
      assert.ok(props.has(name), `DonutChart는 \`${name}\`을 읽지 않습니다 — 넘겨도 무시됩니다`);
    }
  }
});

test('필수 prop(slices)을 빠뜨리지 않는다 — 빠지면 빈 고리가 그려진다', () => {
  const { props } = donutContract();
  const required = [...props].filter(([, v]) => v.required).map(([k]) => k);
  assert.ok(required.includes('slices'), 'DonutChart의 필수 prop에 slices가 없습니다 (계약이 바뀌었으면 이 시험도 고칩니다)');
  for (const { sf, attrs } of portfolioCalls()) {
    const given = new Set(attrs.map((a) => a.name.getText(sf)));
    for (const r of required) assert.ok(given.has(r), `<DonutChart>에 필수 prop \`${r}\`이 없습니다`);
  }
});

test('slices의 각 조각은 DonutChart가 그리는 데 쓰는 키(pct 포함)를 모두 싣는다', () => {
  const { sliceKeys } = donutContract();
  assert.ok(sliceKeys.includes('pct'), 'slices 원소 타입에서 pct를 찾지 못했습니다');
  for (const { sf, attrs } of portfolioCalls()) {
    const slices = attrs.find((a) => a.name.getText(sf) === 'slices');
    assert.ok(slices, 'slices prop이 없습니다');
    const objs = [];
    walk(slices, (n) => { if (ts.isObjectLiteralExpression(n)) objs.push(n); });
    assert.ok(objs.length >= 1, 'slices 조각을 만드는 객체 리터럴을 찾지 못했습니다');
    const keys = new Set(objs[0].properties.map((p) => p.name?.getText(sf)).filter(Boolean));
    for (const k of sliceKeys) assert.ok(keys.has(k), `slices 조각에 \`${k}\`이 없습니다`);
  }
});
