import type { ReactNode } from "react";
import { Button, SelectInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { blankExpression, type ExpressionCondition, type FormatExpression, type ExpressionTrace } from "../lib/custom-format-expression.js";
export type { ExpressionCondition, FormatExpression, ExpressionTrace } from "../lib/custom-format-expression.js";
export function CustomFormatExpressionEditor({
  value,
  onChange,
  disabled,
  renderCondition,
  path = "1",
}: {
  value: FormatExpression;
  onChange: (node: FormatExpression) => void;
  disabled: boolean;
  renderCondition: (
    condition: ExpressionCondition,
    change: (next: ExpressionCondition) => void
  ) => ReactNode;
  path?: string;
}) {
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2 rounded-control border border-rule p-2">
      <legend className="px-1 text-xs">{t("customFormatExpressionEditor.expressionNode", { path })}</legend>
      <div className="flex flex-wrap gap-2">
        {value.op !== "condition" && value.op !== "not" && (
          <SelectInput
            aria-label={t("customFormatExpressionEditor.groupOperator", { path })}
            value={value.op}
            onChange={(event) => onChange({ ...value, op: event.target.value as "all" | "any" })}
          >
            <option value="all">{t("customFormatExpressionEditor.andAllMustMatch")}</option>
            <option value="any">{t("customFormatExpressionEditor.orAnyMayMatch")}</option>
          </SelectInput>
        )}
        {value.op === "not" ? (
          <Button onClick={() => onChange(value.node)}>{t("customFormatExpressionEditor.removeNotAt", { path })}</Button>
        ) : (
          <Button onClick={() => onChange({ op: "not", node: value })}>{t("customFormatExpressionEditor.wrapNotAt", { path })}</Button>
        )}
        {value.op === "condition" && (
          <>
            <Button onClick={() => onChange({ op: "all", nodes: [value, blankExpression()] })}>{t("customFormatExpressionEditor.groupAndAt", { path })}
            </Button>
            <Button onClick={() => onChange({ op: "any", nodes: [value, blankExpression()] })}>{t("customFormatExpressionEditor.groupOrAt", { path })}
            </Button>
          </>
        )}
      </div>
      {value.op === "condition" ? (
        renderCondition(value.condition, (condition) => onChange({ op: "condition", condition }))
      ) : value.op === "not" ? (
        <CustomFormatExpressionEditor
          value={value.node}
          onChange={(node) => onChange({ op: "not", node })}
          disabled={disabled}
          renderCondition={renderCondition}
          path={`${path}.not`}
        />
      ) : (
        <>
          {value.nodes.map((node, index) => (
            <div key={index} className="min-w-0 space-y-1">
              <CustomFormatExpressionEditor
                value={node}
                onChange={(next) =>
                  onChange({
                    ...value,
                    nodes: value.nodes.map((item, at) => (at === index ? next : item)),
                  })
                }
                disabled={disabled}
                renderCondition={renderCondition}
                path={`${path}.${index + 1}`}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={value.nodes.length <= 1}
                  onClick={() =>
                    onChange({ ...value, nodes: value.nodes.filter((_, at) => at !== index) })
                  }
                >{t("customFormatExpressionEditor.removeNode", { path, index: index + 1 })}
                </Button>
                <Button
                  disabled={index === 0}
                  onClick={() => {
                    const nodes = [...value.nodes];
                    [nodes[index - 1], nodes[index]] = [nodes[index]!, nodes[index - 1]!];
                    onChange({ ...value, nodes });
                  }}
                >{t("customFormatExpressionEditor.moveNodeEarlier", { path, index: index + 1 })}</Button>
              </div>
            </div>
          ))}
          <Button
            onClick={() => onChange({ ...value, nodes: [...value.nodes, blankExpression()] })}
          >{t("customFormatExpressionEditor.addConditionTo", { path })}
          </Button>
        </>
      )}
    </fieldset>
  );
}
export function CustomFormatTrace({ tree }: { tree: ExpressionTrace }) {
  return (
    <li className="break-words text-xs">
      <span>
        {tree.op.toUpperCase()}: {tree.status}
        {tree.reason ? ` — ${tree.reason}` : ""}
      </span>
      {tree.children?.length ? (
        <ul className="ml-3 border-l border-rule pl-2">
          {tree.children.map((child, index) => (
            <CustomFormatTrace key={index} tree={child} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
