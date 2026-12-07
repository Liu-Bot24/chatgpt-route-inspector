import type { ModelLabelSource, RouteAssessment, RouteFields, RouteModelSource } from './types';

function normalized(value: string | null): string | null {
  return value?.trim().toLowerCase() || null;
}

function isSupportedAutoThinking(model: string | null): boolean {
  const version = model?.match(/^gpt-(\d+)(?:-(\d+))?-auto-thinking$/);
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 5);
}

export interface AssessOptions {
  /**
   * A reload has no request. When the saved conversation keeps resolved_model_slug, the answer
   * label stands in for the chosen model: a rerouted answer keeps the chosen model as its label.
   */
  labelAsRequest?: boolean;
}

export function assessRoute(fields: RouteFields, options: AssessOptions = {}): RouteAssessment {
  if (fields.taskKind) {
    const evidence = assessRoute({ ...fields, taskKind: null }, options);
    return { ...evidence, verdict: fields.taskKind,
      reasons: [...evidence.reasons, '已识别专用任务；保留路由证据，不以任务模型与所选聊天模型不同判定降级'] };
  }
  const requested = normalized(fields.requestedModel);
  const routeCandidates: Array<{ source: RouteModelSource; model: string | null }> = [
    { source: 'resolved_model_slug', model: normalized(fields.resolvedModelSlug) },
    { source: 'server_ste_metadata.model_slug', model: normalized(fields.serverModelSlug) }
  ];
  const labelCandidates: Array<{ source: ModelLabelSource; model: string | null }> = [
    { source: 'assistant.metadata.model_slug', model: normalized(fields.responseModelSlug) },
    { source: 'assistant[data-message-model-slug]', model: normalized(fields.domModelSlug) }
  ];
  const presentRoutes = routeCandidates.filter((candidate): candidate is { source: RouteModelSource; model: string } => candidate.model !== null);
  const presentLabels = labelCandidates.filter((candidate): candidate is { source: ModelLabelSource; model: string } => candidate.model !== null);
  const modelLabelSources = presentLabels.map((candidate) => candidate.source);
  const modelLabels = [...new Set(presentLabels.map((candidate) => candidate.model))];
  const modelLabelConflict = modelLabels.length > 1;
  const modelLabel = modelLabelConflict ? null : modelLabels[0] ?? null;
  const reasons: string[] = [];

  if (requested) reasons.push(`请求模型：${requested}`);
  for (const candidate of presentRoutes) reasons.push(`${candidate.source}：${candidate.model}（显式响应路由字段）`);
  for (const candidate of presentLabels) reasons.push(`${candidate.source}：${candidate.model}（模型标签）`);
  if (modelLabelConflict) reasons.push('模型标签字段互相不同');

  // resolved_model_slug is the server's own statement of which model answered: when it is
  // present it decides, and a disagreeing server_ste_metadata value is only listed.
  const resolvedRoute = presentRoutes.find((candidate) => candidate.source === 'resolved_model_slug');
  const deciding = resolvedRoute ? presentRoutes.filter((candidate) => candidate.model === resolvedRoute.model) : presentRoutes;
  if (resolvedRoute) {
    for (const candidate of presentRoutes) {
      if (candidate.model !== resolvedRoute.model) reasons.push(`${candidate.source} 与 resolved_model_slug 不同；以 resolved_model_slug 为准`);
    }
  }
  const explicitRouteSources = deciding.map((candidate) => candidate.source);
  const routeModels = [...new Set(deciding.map((candidate) => candidate.model))];
  const explicitRouteConflict = routeModels.length > 1;
  const explicitRouteModel = explicitRouteConflict ? null : routeModels[0] ?? null;
  // Standard auto-thinking routes at version 5.5 or later; no mini or other variants.
  // Keep conflicting server fields and every other route on the existing assessment path.
  const autoRouteModel = presentRoutes.length > 0 ? explicitRouteModel : modelLabel;
  if (isSupportedAutoThinking(autoRouteModel)) {
    return {
      verdict: 'auto_reasoning',
      routeModel: autoRouteModel,
      routeModelSources: presentRoutes.length > 0 ? explicitRouteSources : modelLabelSources,
      modelLabel,
      modelLabelSources,
      modelLabelConflict,
      reasons: [...reasons, `响应路由为 ${autoRouteModel}，标记为自动推理`]
    };
  }
  if (explicitRouteConflict) {
    return {
      verdict: 'conflict',
      routeModel: null,
      routeModelSources: explicitRouteSources,
      modelLabel,
      modelLabelSources,
      modelLabelConflict,
      reasons: [...reasons, '响应路由证据字段之间存在不一致']
    };
  }

  const base = { modelLabel, modelLabelSources, modelLabelConflict };
  if (explicitRouteModel) {
    const result = (verdict: RouteAssessment['verdict'], reason: string, conflict = false): RouteAssessment => ({
      ...base,
      verdict,
      routeModel: conflict ? null : explicitRouteModel,
      routeModelSources: conflict ? [...explicitRouteSources, ...modelLabelSources] : explicitRouteSources,
      reasons: [...reasons, reason]
    });
    const labelDiffers = presentLabels.some((candidate) => candidate.model !== explicitRouteModel);
    // The server's own route report outranks the message label: a rerouted turn can keep
    // the requested model as its label while the route field names another model.
    if (requested && requested !== 'auto' && explicitRouteModel !== requested) return result('mismatch', '服务器报告的模型与请求模型不同');
    if (!requested && options.labelAsRequest && resolvedRoute && modelLabel && !modelLabelConflict) {
      return explicitRouteModel === modelLabel
        ? result('normal', '会话保存的 resolved_model_slug 与回答标签（所选模型）一致')
        : result('mismatch', '会话保存的 resolved_model_slug 与回答标签（所选模型）不同');
    }
    if (labelDiffers) return result('conflict', '响应路由证据字段之间存在不一致', true);
    if (requested === 'auto') return result('auto_reasoning', '请求模型为 auto，已取得响应路由；标记为自动推理');
    if (!requested) return result('unknown', '已取得响应路由模型，但当前记录没有对应的请求模型');
    return result('normal', '请求模型与服务器报告的模型一致');
  }

  if (!modelLabel) {
    reasons.push(modelLabelConflict
      ? '模型标签字段互相不同，无法确定响应路由'
      : '响应中没有可用的响应路由字段或模型标签');
    return { ...base, verdict: 'unknown', routeModel: null, routeModelSources: [], reasons };
  }
  // A label alone is shown, but it is not a route report: a matching label is not "normal".
  const labelOnly = (verdict: RouteAssessment['verdict'], reason: string): RouteAssessment => ({
    ...base, verdict, routeModel: modelLabel, routeModelSources: modelLabelSources,
    reasons: [...reasons, `未取得服务器路由字段；仅有模型标签 ${modelLabel}`, reason]
  });
  if (requested === 'auto') return labelOnly('auto_reasoning', '请求模型为 auto，标记为自动推理');
  if (requested && modelLabel !== requested) return labelOnly('mismatch', '模型标签与请求模型不同');
  return labelOnly('unknown', requested ? '模型标签与请求一致，但没有服务器路由字段，不能判断' : '当前记录没有对应的请求模型');
}
