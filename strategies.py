"""
Excel标注处理工具 — 操作策略
每种数据处理操作封装为一个策略类，支持执行和代码生成
"""
import pandas as pd
import os
import re
import numpy as np
from config import Config


def eval_formula(df, formula):
    """安全地计算公式，支持反引号包裹的中文列名"""
    def _replace_col_ref(m):
        col_name = m.group(1)
        return f'df["{col_name}"]' if col_name in df.columns else m.group(0)
    expr = re.sub(r'`([^`]+)`', _replace_col_ref, formula)
    try:
        return eval(expr, {'__builtins__': {}}, {'df': df, 'np': np, 'pd': pd})
    except Exception as e:
        raise ValueError(f'公式执行失败: {str(e)}。公式: {formula} -> 转换后: {expr}')


class OperationStrategy:
    """操作策略基类"""
    type_name = ''

    def execute(self, df, op):
        raise NotImplementedError

    def generate_code(self, op):
        return []


class RenameColumnStrategy(OperationStrategy):
    type_name = 'rename_column'

    def execute(self, df, op):
        col, new_name = op.get('column'), op.get('new_name')
        if col in df.columns:
            return df.rename(columns={col: new_name})
        return df

    def generate_code(self, op):
        return [f'    df = df.rename(columns={{{repr(op["column"])}: {repr(op["new_name"])}}})']


class DeleteColumnStrategy(OperationStrategy):
    type_name = 'delete_column'

    def execute(self, df, op):
        cols = op.get('columns', [])
        return df.drop(columns=[c for c in cols if c in df.columns])

    def generate_code(self, op):
        cols = op.get('columns', [])
        if len(cols) == 1:
            return [f'    df = df.drop(columns=[{repr(cols[0])}], errors="ignore")']
        cols_repr = ', '.join(repr(c) for c in cols)
        return [f'    df = df.drop(columns=[{cols_repr}], errors="ignore")']


class FilterRowsStrategy(OperationStrategy):
    type_name = 'filter_rows'

    def execute(self, df, op):
        col, cond, val = op.get('column'), op.get('condition'), op.get('value')
        if col not in df.columns:
            return df
        if cond == '>':  return df[df[col] > float(val)]
        if cond == '>=': return df[df[col] >= float(val)]
        if cond == '<':  return df[df[col] < float(val)]
        if cond == '<=': return df[df[col] <= float(val)]
        if cond == '==': return df[df[col].astype(str) == str(val)]
        if cond == '!=': return df[df[col].astype(str) != str(val)]
        if cond == 'contains': return df[df[col].astype(str).str.contains(str(val), na=False)]
        return df

    def generate_code(self, op):
        col, cond, val = op['column'], op['condition'], op['value']
        if cond in ('>', '>=', '<', '<='):
            return [f'    df = df[pd.to_numeric(df[{repr(col)}], errors="coerce") {cond} {val}]']
        if cond in ('==', '!='):
            return [f'    df = df[df[{repr(col)}].astype(str) {cond} {repr(val)}]']
        return [f'    df = df[df[{repr(col)}].astype(str).str.contains({repr(val)}, na=False)]']


class CalculateColumnStrategy(OperationStrategy):
    type_name = 'calculate_column'

    def execute(self, df, op):
        new_col = op.get('new_column')
        if op.get('calc_type', 'formula') == 'formula':
            df[new_col] = eval_formula(df, op.get('formula'))
        else:
            func, target = op.get('function'), op.get('target_column')
            if not target:
                for c in df.columns:
                    if c != new_col and pd.api.types.is_numeric_dtype(df[c]):
                        target = c; break
                if not target:
                    for c in df.columns:
                        if c != new_col: target = c; break
            if target:
                if func in ('sum', 'mean', 'max', 'min', 'count'):
                    df[new_col] = getattr(df[target], func)()
                elif func in ('upper', 'lower', 'len', 'strip'):
                    df[new_col] = getattr(df[target].astype(str).str, func if func != 'len' else 'len')()
        return df

    def generate_code(self, op):
        new_col = repr(op['new_column'])
        if op.get('calc_type') == 'formula':
            return [f'    df[{new_col}] = eval_formula(df, {repr(op["formula"])})']
        func = op.get('function')
        target = repr(op.get('target_column', ''))
        func_map = {'sum': 'sum()', 'mean': 'mean()', 'max': 'max()', 'min': 'min()',
                    'count': 'count()', 'upper': 'astype(str).str.upper()',
                    'lower': 'astype(str).str.lower()', 'len': 'astype(str).str.len()',
                    'strip': 'astype(str).str.strip()'}
        if not op.get('target_column'):
            code = [f'    _target = next((c for c in df.columns '
                    f'if c != {new_col} and pd.api.types.is_numeric_dtype(df[c])), None)']
            if func in func_map:
                code.append(f'    df[{new_col}] = df[_target].{func_map[func]}')
            return code
        if func in func_map:
            return [f'    df[{new_col}] = df[{target}].{func_map[func]}']
        return []


class ModifyColumnStrategy(OperationStrategy):
    type_name = 'modify_column'

    def execute(self, df, op):
        col = op.get('column')
        if col not in df.columns:
            return df
        mtype = op.get('modify_type')
        if mtype == 'replace':
            df[col] = df[col].astype(str).str.replace(op.get('find', ''), op.get('replace', ''))
        elif mtype == 'function':
            func = op.get('function')
            if func in ('upper', 'lower', 'strip', 'title', 'len'):
                df[col] = getattr(df[col].astype(str).str, func)()
            elif func == 'round':
                df[col] = pd.to_numeric(df[col], errors='coerce').round(2)
            elif func == 'abs':
                df[col] = pd.to_numeric(df[col], errors='coerce').abs()
            elif func == 'int':
                df[col] = pd.to_numeric(df[col], errors='coerce').astype('Int64')
            elif func == 'float':
                df[col] = pd.to_numeric(df[col], errors='coerce')
        elif mtype == 'condition':
            cond_col = op.get('cond_column')
            cond_expr = op.get('cond_expr', '').strip()
            cond_value = op.get('cond_value', '')
            if cond_col in df.columns:
                m = re.match(r'^\s*(>=|<=|==|!=|>|<|contains)\s*(.+)$', cond_expr)
                if m:
                    sym, sval = m.group(1), m.group(2).strip()
                    if sym == '>':   mask = pd.to_numeric(df[cond_col], errors='coerce') > float(sval)
                    elif sym == '>=': mask = pd.to_numeric(df[cond_col], errors='coerce') >= float(sval)
                    elif sym == '<':  mask = pd.to_numeric(df[cond_col], errors='coerce') < float(sval)
                    elif sym == '<=': mask = pd.to_numeric(df[cond_col], errors='coerce') <= float(sval)
                    elif sym == '==': mask = df[cond_col].astype(str) == sval
                    elif sym == '!=': mask = df[cond_col].astype(str) != sval
                    elif sym == 'contains': mask = df[cond_col].astype(str).str.contains(sval, na=False)
                    else: mask = None
                    if mask is not None:
                        df.loc[mask, col] = cond_value
        return df

    def generate_code(self, op):
        col = repr(op['column'])
        mtype = op.get('modify_type')
        if mtype == 'replace':
            return [f'    df[{col}] = df[{col}].astype(str).str.replace({repr(op.get("find",""))}, {repr(op.get("replace",""))})']
        if mtype == 'function':
            func = op.get('function')
            str_funcs = {'upper': 'astype(str).str.upper()', 'lower': 'astype(str).str.lower()',
                         'strip': 'astype(str).str.strip()', 'title': 'astype(str).str.title()',
                         'len': 'astype(str).str.len()'}
            num_funcs = {'round': 'round(2)', 'abs': 'abs()', 'int': 'astype("Int64")', 'float': ''}
            if func in str_funcs: return [f'    df[{col}] = df[{col}].{str_funcs[func]}']
            if func in num_funcs: return [f'    df[{col}] = pd.to_numeric(df[{col}], errors="coerce").{num_funcs[func]}']
        if mtype == 'condition':
            cc = repr(op.get('cond_column')); cv = repr(op.get('cond_value', ''))
            m = re.match(r'^\s*(>=|<=|==|!=|>|<|contains)\s*(.+)$', op.get('cond_expr', '').strip())
            if m:
                sym, sval = m.group(1), m.group(2).strip()
                if sym in ('>', '>=', '<', '<='):
                    return [f'    mask = pd.to_numeric(df[{cc}], errors="coerce") {sym} {sval}',
                            f'    df.loc[mask, {col}] = {cv}']
                if sym in ('==', '!='):
                    return [f'    mask = df[{cc}].astype(str) {sym} {repr(sval)}',
                            f'    df.loc[mask, {col}] = {cv}']
                return [f'    mask = df[{cc}].astype(str).str.contains({repr(sval)}, na=False)',
                        f'    df.loc[mask, {col}] = {cv}']
        return []


class MergeFilesStrategy(OperationStrategy):
    type_name = 'merge_files'

    def execute(self, df, op):
        second = op.get('second_file')
        if not second: return df
        path = os.path.join(Config.UPLOAD_FOLDER, second)
        if not os.path.exists(path): return df
        df2 = pd.read_csv(path) if second.lower().endswith('.csv') else pd.read_excel(path)
        merge_col = op.get('merge_column')
        if merge_col in df.columns and merge_col in df2.columns:
            return df.merge(df2, on=merge_col, how=op.get('merge_type', 'inner'))
        return df

    def generate_code(self, op):
        sf = repr(op['second_file']); mc = repr(op['merge_column']); mt = repr(op.get('merge_type', 'inner'))
        return [
            f'    read_fn2 = pd.read_csv if {sf}.endswith(".csv") else pd.read_excel',
            f'    df2 = read_fn2({sf})',
            f'    df = df.merge(df2, on={mc}, how={mt})']


class GroupByStrategy(OperationStrategy):
    type_name = 'group_by'

    def execute(self, df, op):
        group_cols = [c for c in op.get('group_columns', []) if c in df.columns]
        agg_cfg = op.get('agg_config', [])
        if not group_cols or not agg_cfg: return df
        agg_dict = {}
        rename_map = {}
        for ac in agg_cfg:
            col = ac.get('column')
            if col in df.columns:
                agg_dict[col] = ac.get('function')
                rename_map[col] = ac.get('new_name') or f'{col}_{ac["function"]}'
        if not agg_dict: return df
        return df.groupby(group_cols, as_index=False).agg(agg_dict).rename(columns=rename_map)

    def generate_code(self, op):
        gcs = op.get('group_columns', [])
        ac = op.get('agg_config', [])
        if not gcs or not ac: return []
        agg_items = [f'{repr(a["column"])}: {repr(a["function"])}' for a in ac]
        ren_items = [f'{repr(a["column"])}: {repr(a.get("new_name") or a["column"] + "_" + a["function"])}' for a in ac]
        cols_list = '[' + ', '.join(repr(c) for c in gcs) + ']'
        return [
            '    df = (df',
            f'        .groupby({cols_list}, as_index=False)',
            f'        .agg({{' + ', '.join(agg_items) + '})',
            f'        .rename(columns={{' + ', '.join(ren_items) + '}}))']


class RegressionStrategy(OperationStrategy):
    type_name = 'regression'

    def execute(self, df, op):
        from sklearn.linear_model import LinearRegression
        feature_cols, target_col = op.get('feature_columns', []), op.get('target_column')
        if not feature_cols or target_col not in df.columns:
            raise ValueError('请指定有效的自变量列和因变量列')
        X_cols = [c for c in feature_cols if c in df.columns]
        if not X_cols: raise ValueError(f'自变量列不存在: {feature_cols}')
        non_num = [c for c in X_cols if not pd.api.types.is_numeric_dtype(df[c])]
        if non_num: raise ValueError(f'自变量列必须为数值: {non_num}')
        if not pd.api.types.is_numeric_dtype(df[target_col]):
            raise ValueError(f'因变量列必须为数值: {target_col}')
        X = df[X_cols].apply(pd.to_numeric, errors='coerce')
        y = pd.to_numeric(df[target_col], errors='coerce')
        valid = X.notna().all(axis=1) & y.notna()
        if valid.sum() < 2: raise ValueError('有效数据不足，至少需要2行')
        model = LinearRegression().fit(X[valid], y[valid])
        pred_col = op.get('pred_column', f'{target_col}_预测')
        df[pred_col] = model.predict(X.fillna(0))
        op['_model_info'] = {
            'r2': float(model.score(X[valid], y[valid])),
            'coef': dict(zip(X_cols, [float(c) for c in model.coef_])),
            'intercept': float(model.intercept_), 'n_samples': int(valid.sum())
        }
        return df

    def generate_code(self, op):
        feats = '[' + ', '.join(repr(c) for c in op.get('feature_columns', [])) + ']'
        tc = repr(op.get('target_column'))
        pc = repr(op.get('pred_column', f'{op["target_column"]}_预测'))
        lines = [
            '    from sklearn.linear_model import LinearRegression',
            f'    feature_cols = {feats}',
            f'    X = df[feature_cols].apply(pd.to_numeric, errors="coerce")',
            f'    y = pd.to_numeric(df[{tc}], errors="coerce")',
            '    mask = X.notna().all(axis=1) & y.notna()',
            '    model = LinearRegression()',
            '    model.fit(X[mask], y[mask])',
            f'    df[{pc}] = model.predict(X.fillna(0))']
        if op.get('_model_info'):
            lines += [
                '    print(f"R2 = {model.score(X[mask], y[mask]):.4f}")',
                '    print("系数:", dict(zip(feature_cols, model.coef_)))',
                '    print("截距:", model.intercept_)']
        return lines


class KMeansClusterStrategy(OperationStrategy):
    type_name = 'kmeans_cluster'

    def execute(self, df, op):
        from sklearn.cluster import KMeans
        from sklearn.preprocessing import StandardScaler
        feature_cols = op.get('feature_columns', [])
        n_clusters = op.get('n_clusters', 3)
        label_col = op.get('label_column', '聚类标签')
        if not feature_cols: raise ValueError('请指定聚类特征列')
        X_cols = [c for c in feature_cols if c in df.columns]
        if not X_cols: raise ValueError(f'自变量列不存在: {feature_cols}')
        non_num = [c for c in X_cols if not pd.api.types.is_numeric_dtype(df[c])]
        if non_num: raise ValueError(f'聚类列必须为数值: {non_num}')
        X = df[X_cols].apply(pd.to_numeric, errors='coerce')
        valid = X.notna().all(axis=1)
        if int(valid.sum()) < n_clusters:
            raise ValueError(f'有效数据不足（{int(valid.sum())}），至少需要 {n_clusters} 行')
        X_scaled = StandardScaler().fit_transform(X[valid])
        labels = KMeans(n_clusters=n_clusters, random_state=42, n_init=10).fit_predict(X_scaled)
        df[label_col] = -1
        df.loc[valid, label_col] = labels
        custom = op.get('custom_labels', '')
        if custom:
            lbls = [l.strip() for l in custom.split(',') if l.strip()]
            while len(lbls) < n_clusters: lbls.append(f'簇{len(lbls)}')
            lmap = {i: lbls[i] for i in range(n_clusters)}
            df[label_col] = df[label_col].apply(lambda x: lmap.get(int(x), '异常') if x >= 0 else '异常')
        else:
            df[label_col] = df[label_col].apply(lambda x: f'簇{x}' if x >= 0 else '异常')
        return df

    def generate_code(self, op):
        feats = '[' + ', '.join(repr(c) for c in op.get('feature_columns', [])) + ']'
        nc = op.get('n_clusters', 3); lc = repr(op.get('label_column', '聚类标签'))
        lines = [
            '    from sklearn.cluster import KMeans',
            '    from sklearn.preprocessing import StandardScaler',
            f'    feature_cols = {feats}',
            '    X = df[feature_cols].apply(pd.to_numeric, errors="coerce")',
            '    mask = X.notna().all(axis=1)',
            '    X_scaled = StandardScaler().fit_transform(X[mask])',
            f'    kmeans = KMeans(n_clusters={nc}, random_state=42, n_init=10)',
            '    labels = kmeans.fit_predict(X_scaled)',
            f'    df[{lc}] = -1',
            f'    df.loc[mask, {lc}] = labels']
        custom = op.get('custom_labels', '')
        if custom:
            lines += [
                f'    custom_labels = {repr(custom)}',
                '    if custom_labels:',
                '        labels_list = [l.strip() for l in custom_labels.split(",") if l.strip()]',
                f'        while len(labels_list) < {nc}: labels_list.append(f"簇{{len(labels_list)}}")',
                f'        label_map = {{i: labels_list[i] for i in range({nc})}}',
                f'        df[{lc}] = df[{lc}].apply(lambda x: label_map.get(int(x), "异常") if x >= 0 else "异常")',
                '    else:',
                f'        df[{lc}] = df[{lc}].apply(lambda x: f"簇{{x}}" if x >= 0 else "异常")']
        else:
            lines.append(f'    df[{lc}] = df[{lc}].apply(lambda x: f"簇{{x}}" if x >= 0 else "异常")')
        return lines


class MapValuesStrategy(OperationStrategy):
    type_name = 'map_values'

    def execute(self, df, op):
        col = op.get('column')
        kv_pairs = op.get('kv_pairs', [])
        if col not in df.columns: raise ValueError(f'列不存在: {col}')
        if not kv_pairs: raise ValueError('请提供至少一个映射键值对')
        mapping = {str(p['key']): p['value'] for p in kv_pairs if 'key' in p and 'value' in p}
        df[col] = df[col].apply(lambda x: mapping.get(str(x), x) if pd.notna(x) else x)
        return df

    def generate_code(self, op):
        col = repr(op.get('column', ''))
        kv_pairs = op.get('kv_pairs', [])
        if not kv_pairs: return []
        mapping_repr = '{' + ', '.join(repr(p['key']) + ': ' + repr(p['value']) for p in kv_pairs) + '}'
        return [
            f'    mapping = {mapping_repr}',
            f'    df[{col}] = df[{col}].apply(lambda x: mapping.get(str(x), x) if pd.notna(x) else x)']


# ---------- 策略注册表 ----------
OPERATION_REGISTRY = {}
for _cls in [
    RenameColumnStrategy, DeleteColumnStrategy, FilterRowsStrategy,
    CalculateColumnStrategy, ModifyColumnStrategy, MergeFilesStrategy,
    GroupByStrategy, RegressionStrategy, KMeansClusterStrategy, MapValuesStrategy
]:
    _inst = _cls()
    OPERATION_REGISTRY[_inst.type_name] = _inst
