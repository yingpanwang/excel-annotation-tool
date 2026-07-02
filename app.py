"""
Excel标注处理工具 - 主应用（简化版）
支持上传多个Excel文件，通过可视化配置列操作，生成处理后的Excel和对应的Python代码
"""

from flask import Flask, render_template, request, jsonify, send_file
import pandas as pd
import os
import re
import uuid
from datetime import datetime
from config import Config

app = Flask(__name__)
app.config.from_object(Config)
Config.init_folders()

# 存储用户会话数据
user_sessions = {}


def safe_filename(filename):
    """生成安全的文件名，保留中文字符"""
    # 分离文件名和扩展名
    if '.' in filename:
        name, ext = filename.rsplit('.', 1)
        ext = '.' + ext
    else:
        name = filename
        ext = ''

    # 替换不安全字符为下划线，但保留中文字符
    safe_name = re.sub(r'[\\/:*?"<>|\r\n\t]', '_', name)
    safe_name = safe_name.strip(' .')
    if not safe_name:
        safe_name = 'file_' + uuid.uuid4().hex[:8]

    result = safe_name + ext
    return result


def eval_formula(df, formula):
    """
    安全地计算公式，支持中文列名（包括含特殊字符的列名）。
    将 `列名` 形式的引用替换为 df["列名"]，然后用 eval 执行。
    """
    import numpy as np

    # 构建表达式：把 `列名` 替换为 df["列名"]
    expr = formula

    def replace_col_ref(m):
        col_name = m.group(1)
        if col_name in df.columns:
            return f'df["{col_name}"]'
        return m.group(0)

    # 替换所有 `列名` 引用
    expr = re.sub(r'`([^`]+)`', replace_col_ref, expr)

    # 安全命名空间
    safe_ns = {
        'df': df,
        'np': np,
        'pd': pd,
    }

    try:
        result = eval(expr, {"__builtins__": {}}, safe_ns)
        return result
    except Exception as e:
        raise ValueError(f'公式执行失败: {str(e)}。公式: {formula} -> 转换后: {expr}')


def get_unique_filename(upload_folder, filename):
    """如果文件已存在，添加数字后缀"""
    filepath = os.path.join(upload_folder, filename)
    if not os.path.exists(filepath):
        return filename

    if '.' in filename:
        name, ext = filename.rsplit('.', 1)
        ext = '.' + ext
    else:
        name = filename
        ext = ''

    counter = 1
    while True:
        new_filename = f"{name}_{counter}{ext}"
        new_filepath = os.path.join(upload_folder, new_filename)
        if not os.path.exists(new_filepath):
            return new_filename
        counter += 1


def allowed_file(filename):
    """检查文件扩展名是否允许"""
    return '.' in filename and \
           filename.rsplit('.', 1)[1].lower() in Config.ALLOWED_EXTENSIONS


@app.route('/')
def index():
    """主页"""
    return render_template('index.html')


@app.route('/upload', methods=['POST'])
def upload_files():
    """上传Excel文件"""
    # 兼容 files 和 files[] 两种字段名
    files = request.files.getlist('files')
    if not files:
        files = request.files.getlist('files[]')
    if not files:
        return jsonify({'error': '没有上传文件'}), 400

    # 获取或创建 session_id
    session_id = request.form.get('session_id')
    if not session_id or session_id not in user_sessions:
        session_id = datetime.now().strftime('%Y%m%d%H%M%S%f')
        user_sessions[session_id] = {
            'files': [],
            'operations': []
        }

    uploaded_files = []

    for file in files:
        if file and allowed_file(file.filename):
            original_name = file.filename
            # 使用安全的文件名（保留中文）
            safe_name = safe_filename(original_name)
            # 避免重名
            unique_name = get_unique_filename(Config.UPLOAD_FOLDER, safe_name)
            filepath = os.path.join(Config.UPLOAD_FOLDER, unique_name)
            file.save(filepath)

            # 读取Excel文件信息
            try:
                if unique_name.lower().endswith('.csv'):
                    df = pd.read_csv(filepath)
                else:
                    df = pd.read_excel(filepath)

                file_info = {
                    'filename': unique_name,
                    'original_name': original_name,
                    'columns': df.columns.tolist(),
                    'rows': len(df),
                    'row_count': len(df),
                    'column_count': len(df.columns)
                }
                uploaded_files.append(file_info)
            except Exception as e:
                return jsonify({'error': f'读取文件 {original_name} 失败: {str(e)}'}), 400
        else:
            return jsonify({'error': f'不支持的文件格式: {file.filename}。仅支持 {", ".join(Config.ALLOWED_EXTENSIONS)}'}), 400

    # 保存到会话
    user_sessions[session_id]['files'].extend(uploaded_files)

    return jsonify({
        'success': True,
        'session_id': session_id,
        'files': user_sessions[session_id]['files']
    })


@app.route('/preview/<filename>')
def preview_file(filename):
    """预览Excel文件数据"""
    from urllib.parse import unquote
    filename = unquote(filename)
    filepath = os.path.join(Config.UPLOAD_FOLDER, filename)

    if not os.path.exists(filepath):
        return jsonify({'error': '文件不存在: ' + filename}), 404

    try:
        if filename.lower().endswith('.csv'):
            df = pd.read_csv(filepath)
        else:
            df = pd.read_excel(filepath)

        # 返回前100行数据用于预览
        # 处理 NaN / inf 等不能 JSON 序列化的值
        preview_data = df.head(100).fillna('').to_dict('records')
        # 把任何 numpy NaN / inf / 非 Python 原生类型 替换为空字符串
        import math
        for row in preview_data:
            for k, v in list(row.items()):
                if v is None:
                    row[k] = ''
                    continue
                # 检查 numpy / float NaN
                try:
                    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
                        row[k] = ''
                        continue
                except (TypeError, ValueError):
                    pass
                # pd.isna 会处理 numpy.NaT / pandas.NA 等
                try:
                    if pd.isna(v):
                        row[k] = ''
                        continue
                except (TypeError, ValueError):
                    pass
        columns = df.columns.tolist()

        return jsonify({
            'success': True,
            'filename': filename,
            'columns': columns,
            'data': preview_data,
            'preview_rows': len(preview_data),
            'total_rows': len(df)
        })
    except Exception as e:
        return jsonify({'error': f'读取文件失败: {str(e)}'}), 500


@app.route('/delete_file/<filename>', methods=['DELETE'])
def delete_file(filename):
    """删除上传的文件"""
    from urllib.parse import unquote
    filename = unquote(filename)
    filepath = os.path.join(Config.UPLOAD_FOLDER, filename)

    success = True
    if os.path.exists(filepath):
        try:
            os.remove(filepath)
        except Exception:
            success = False

    # 从所有 session 中移除
    for sid, session in user_sessions.items():
        session['files'] = [f for f in session['files'] if f['filename'] != filename]

    return jsonify({'success': success})


@app.route('/get_operations', methods=['GET'])
def get_operations():
    """获取可用的操作类型"""
    operations = [
        {
            'type': 'rename_column',
            'name': '重命名列',
            'description': '修改列的名称'
        },
        {
            'type': 'delete_column',
            'name': '删除列',
            'description': '删除不需要的列'
        },
        {
            'type': 'filter_rows',
            'name': '过滤行',
            'description': '根据条件筛选数据行'
        },
        {
            'type': 'calculate_column',
            'name': '计算新列',
            'description': '根据现有列计算新列'
        },
        {
            'type': 'modify_column',
            'name': '修改列值',
            'description': '修改列中的值（替换/函数/条件）'
        },
        {
            'type': 'merge_files',
            'name': '合并文件',
            'description': '合并多个Excel文件'
        },
        {
            'type': 'group_by',
            'name': '分组聚合',
            'description': '按列分组并计算聚合（sum/mean/max/min/count等）'
        }
    ]

    return jsonify({'operations': operations})


@app.route('/process', methods=['POST'])
def process_files():
    """处理文件并生成结果"""
    data = request.get_json()
    if not data:
        return jsonify({'error': '没有提供处理配置'}), 400

    operations = data.get('operations', [])
    main_file = data.get('main_file')
    session_id = data.get('session_id')

    if not operations:
        return jsonify({'error': '请至少添加一个操作'}), 400
    if not main_file:
        return jsonify({'error': '请指定主文件'}), 400

    # 找到对应的 session
    session = None
    if session_id and session_id in user_sessions:
        session = user_sessions[session_id]
    else:
        # 使用第一个 session
        if user_sessions:
            session = list(user_sessions.values())[0]

    if not session:
        return jsonify({'error': '会话不存在，请重新上传文件'}), 400

    # 加载主文件
    main_filepath = os.path.join(Config.UPLOAD_FOLDER, main_file)
    if not os.path.exists(main_filepath):
        return jsonify({'error': f'主文件不存在: {main_file}'}), 400

    try:
        if main_file.lower().endswith('.csv'):
            result_df = pd.read_csv(main_filepath)
        else:
            result_df = pd.read_excel(main_filepath)
    except Exception as e:
        return jsonify({'error': f'读取主文件失败: {str(e)}'}), 500

    # 执行操作
    try:
        for op in operations:
            op_type = op.get('type')
            if op_type == 'rename_column':
                col = op.get('column')
                new_name = op.get('new_name')
                if col in result_df.columns:
                    result_df = result_df.rename(columns={col: new_name})

            elif op_type == 'delete_column':
                cols = op.get('columns', [])
                result_df = result_df.drop(columns=[c for c in cols if c in result_df.columns])

            elif op_type == 'filter_rows':
                col = op.get('column')
                cond = op.get('condition')
                val = op.get('value')
                if col in result_df.columns:
                    if cond == '>':
                        result_df = result_df[result_df[col] > float(val)]
                    elif cond == '>=':
                        result_df = result_df[result_df[col] >= float(val)]
                    elif cond == '<':
                        result_df = result_df[result_df[col] < float(val)]
                    elif cond == '<=':
                        result_df = result_df[result_df[col] <= float(val)]
                    elif cond == '==':
                        result_df = result_df[result_df[col].astype(str) == str(val)]
                    elif cond == '!=':
                        result_df = result_df[result_df[col].astype(str) != str(val)]
                    elif cond == 'contains':
                        result_df = result_df[result_df[col].astype(str).str.contains(str(val), na=False)]

            elif op_type == 'calculate_column':
                new_column = op.get('new_column')
                calc_type = op.get('calc_type', 'formula')
                if calc_type == 'formula':
                    formula = op.get('formula')
                    try:
                        result_df[new_column] = eval_formula(result_df, formula)
                    except Exception as e:
                        raise ValueError(f'计算公式错误: {str(e)}')
                else:
                    # function 模式 - 对所有数值列或指定列操作
                    func = op.get('function')
                    target_col = op.get('target_column')  # 可选指定列
                    if not target_col:
                        # 默认取第一个数值列
                        for c in result_df.columns:
                            if c != new_column and pd.api.types.is_numeric_dtype(result_df[c]):
                                target_col = c
                                break
                    if not target_col:
                        # 退而求其次取第一列
                        for c in result_df.columns:
                            if c != new_column:
                                target_col = c
                                break
                    if target_col:
                        if func == 'sum':
                            result_df[new_column] = result_df[target_col].sum()
                        elif func == 'mean':
                            result_df[new_column] = result_df[target_col].mean()
                        elif func == 'max':
                            result_df[new_column] = result_df[target_col].max()
                        elif func == 'min':
                            result_df[new_column] = result_df[target_col].min()
                        elif func == 'count':
                            result_df[new_column] = result_df[target_col].count()
                        elif func == 'upper':
                            result_df[new_column] = result_df[target_col].astype(str).str.upper()
                        elif func == 'lower':
                            result_df[new_column] = result_df[target_col].astype(str).str.lower()
                        elif func == 'len':
                            result_df[new_column] = result_df[target_col].astype(str).str.len()
                        elif func == 'strip':
                            result_df[new_column] = result_df[target_col].astype(str).str.strip()

            elif op_type == 'modify_column':
                col = op.get('column')
                modify_type = op.get('modify_type')
                if col in result_df.columns:
                    if modify_type == 'replace':
                        find_val = op.get('find', '')
                        replace_val = op.get('replace', '')
                        result_df[col] = result_df[col].astype(str).str.replace(find_val, replace_val)
                    elif modify_type == 'function':
                        func = op.get('function')
                        if func == 'upper':
                            result_df[col] = result_df[col].astype(str).str.upper()
                        elif func == 'lower':
                            result_df[col] = result_df[col].astype(str).str.lower()
                        elif func == 'strip':
                            result_df[col] = result_df[col].astype(str).str.strip()
                        elif func == 'title':
                            result_df[col] = result_df[col].astype(str).str.title()
                        elif func == 'len':
                            result_df[col] = result_df[col].astype(str).str.len()
                        elif func == 'round':
                            result_df[col] = pd.to_numeric(result_df[col], errors='coerce').round(2)
                        elif func == 'abs':
                            result_df[col] = pd.to_numeric(result_df[col], errors='coerce').abs()
                        elif func == 'int':
                            result_df[col] = pd.to_numeric(result_df[col], errors='coerce').astype('Int64')
                        elif func == 'float':
                            result_df[col] = pd.to_numeric(result_df[col], errors='coerce')
                    elif modify_type == 'condition':
                        cond_col = op.get('cond_column')
                        cond_expr = op.get('cond_expr', '').strip()
                        cond_value = op.get('cond_value', '')
                        if cond_col in result_df.columns:
                            # 解析条件表达式，例如 "> 100" 或 "== 北京"
                            m = re.match(r'^\s*(>=|<=|==|!=|>|<|contains)\s*(.+)$', cond_expr)
                            if m:
                                op_sym = m.group(1)
                                op_val = m.group(2).strip()
                                if op_sym == '>':
                                    mask = pd.to_numeric(result_df[cond_col], errors='coerce') > float(op_val)
                                elif op_sym == '>=':
                                    mask = pd.to_numeric(result_df[cond_col], errors='coerce') >= float(op_val)
                                elif op_sym == '<':
                                    mask = pd.to_numeric(result_df[cond_col], errors='coerce') < float(op_val)
                                elif op_sym == '<=':
                                    mask = pd.to_numeric(result_df[cond_col], errors='coerce') <= float(op_val)
                                elif op_sym == '==':
                                    mask = result_df[cond_col].astype(str) == op_val
                                elif op_sym == '!=':
                                    mask = result_df[cond_col].astype(str) != op_val
                                elif op_sym == 'contains':
                                    mask = result_df[cond_col].astype(str).str.contains(op_val, na=False)
                                else:
                                    mask = None
                                if mask is not None:
                                    result_df.loc[mask, col] = cond_value

            elif op_type == 'merge_files':
                second_file = op.get('second_file')
                merge_type = op.get('merge_type', 'inner')
                merge_col = op.get('merge_column')
                if second_file:
                    second_filepath = os.path.join(Config.UPLOAD_FOLDER, second_file)
                    if os.path.exists(second_filepath):
                        if second_file.lower().endswith('.csv'):
                            df2 = pd.read_csv(second_filepath)
                        else:
                            df2 = pd.read_excel(second_filepath)
                        if merge_col in result_df.columns and merge_col in df2.columns:
                            result_df = result_df.merge(df2, on=merge_col, how=merge_type)

            elif op_type == 'group_by':
                # 分组聚合
                group_cols = op.get('group_columns', [])
                agg_config = op.get('agg_config', [])  # [{column, function, new_name}]
                if group_cols and agg_config:
                    # 检查分组列是否存在
                    valid_group_cols = [c for c in group_cols if c in result_df.columns]
                    if not valid_group_cols:
                        raise ValueError(f'分组列不存在: {group_cols}')

                    # 构建聚合字典
                    agg_dict = {}
                    rename_map = {}
                    for ac in agg_config:
                        col = ac.get('column')
                        func = ac.get('function')
                        new_name = ac.get('new_name') or f'{col}_{func}'
                        if col in result_df.columns:
                            agg_dict[col] = func
                            rename_map[col] = new_name

                    if agg_dict:
                        # 执行分组聚合
                        result_df = result_df.groupby(valid_group_cols, as_index=False).agg(agg_dict)
                        # 重命名聚合后的列
                        result_df = result_df.rename(columns=rename_map)

    except Exception as e:
        return jsonify({'error': f'处理失败: {str(e)}'}), 500

    # 保存结果
    timestamp = datetime.now().strftime('%Y%m%d%H%M%S')
    result_filename = f'result_{timestamp}.xlsx'
    result_filepath = os.path.join(Config.OUTPUT_FOLDER, result_filename)

    try:
        result_df.to_excel(result_filepath, index=False)
    except Exception as e:
        return jsonify({'error': f'保存结果失败: {str(e)}'}), 500

    # 生成 Python 代码
    code = generate_python_code(main_file, operations, result_filename)

    # 生成结果预览数据（前50行）
    import math
    preview_df = result_df.head(50).fillna('')
    preview_data = preview_df.to_dict('records')
    for row in preview_data:
        for k, v in list(row.items()):
            if v is None:
                row[k] = ''
                continue
            try:
                if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
                    row[k] = ''
                    continue
            except (TypeError, ValueError):
                pass
            try:
                if pd.isna(v):
                    row[k] = ''
                    continue
            except (TypeError, ValueError):
                pass

    return jsonify({
        'success': True,
        'result_filename': result_filename,
        'result_rows': len(result_df),
        'result_cols': len(result_df.columns),
        'preview_data': preview_data,
        'preview_columns': result_df.columns.tolist(),
        'code': code
    })


def generate_python_code(main_file, operations, result_filename):
    """根据操作生成对应的Python代码（完整可运行）"""
    code_lines = []
    code_lines.append('# -*- coding: utf-8 -*-')
    code_lines.append('"""')
    code_lines.append('自动生成的Excel处理代码')
    code_lines.append(f'生成时间: {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')
    code_lines.append('"""')
    code_lines.append('')
    code_lines.append('import pandas as pd')
    code_lines.append('import numpy as np')
    code_lines.append('import os')
    code_lines.append('import re')
    code_lines.append('')
    code_lines.append('# ========== 配置区域 ==========')
    code_lines.append(f'INPUT_FILE = r"{main_file}"  # 输入文件路径（请修改为实际路径）')
    code_lines.append(f'OUTPUT_FILE = r"{result_filename}"  # 输出文件路径')
    code_lines.append('# ==============================')
    code_lines.append('')
    code_lines.append('')
    code_lines.append('def eval_formula(df, formula):')
    code_lines.append('    """安全计算公式，支持中文列名（用反引号括起来）"""')
    code_lines.append("    expr = re.sub(r'`([^`]+)`', lambda m: f'df[\"{m.group(1)}\"]' if m.group(1) in df.columns else m.group(0), formula)")
    code_lines.append("    return eval(expr, {'__builtins__': {}}, {'df': df, 'np': np, 'pd': pd})")
    code_lines.append('')
    code_lines.append('')
    code_lines.append('def main():')
    code_lines.append('    # 读取文件')
    code_lines.append('    if INPUT_FILE.lower().endswith(".csv"):')
    code_lines.append('        df = pd.read_csv(INPUT_FILE)')
    code_lines.append('    else:')
    code_lines.append('        df = pd.read_excel(INPUT_FILE)')
    code_lines.append('')
    code_lines.append('    result_df = df.copy()')
    code_lines.append('')

    for i, op in enumerate(operations):
        op_type = op.get('type')
        desc = op.get("description", op_type)
        code_lines.append(f'    # 操作 {i+1}: {desc}')

        if op_type == 'rename_column':
            col = op.get('column')
            new_name = op.get('new_name')
            code_lines.append(f'    result_df = result_df.rename(columns={{{repr(col)}: {repr(new_name)}}})')

        elif op_type == 'delete_column':
            cols = op.get('columns', [])
            cols_repr = ', '.join([repr(c) for c in cols])
            code_lines.append(f'    result_df = result_df.drop(columns=[{cols_repr}], errors="ignore")')

        elif op_type == 'filter_rows':
            col = op.get('column')
            cond = op.get('condition')
            val = op.get('value')
            if cond in ['>', '>=', '<', '<=']:
                code_lines.append(f'    result_df = result_df[pd.to_numeric(result_df[{repr(col)}], errors="coerce") {cond} {val}]')
            elif cond == '==':
                code_lines.append(f'    result_df = result_df[result_df[{repr(col)}].astype(str) == {repr(val)}]')
            elif cond == '!=':
                code_lines.append(f'    result_df = result_df[result_df[{repr(col)}].astype(str) != {repr(val)}]')
            elif cond == 'contains':
                code_lines.append(f'    result_df = result_df[result_df[{repr(col)}].astype(str).str.contains({repr(val)}, na=False)]')

        elif op_type == 'calculate_column':
            new_column = op.get('new_column')
            calc_type = op.get('calc_type', 'formula')
            if calc_type == 'formula':
                formula = op.get('formula')
                code_lines.append(f'    result_df[{repr(new_column)}] = eval_formula(result_df, {repr(formula)})')
            else:
                func = op.get('function')
                target_col = op.get('target_column', '')
                if not target_col:
                    code_lines.append(f'    # 自动选择第一个数值列作为目标')
                    code_lines.append(f'    _target_col = None')
                    code_lines.append(f'    for _c in result_df.columns:')
                    code_lines.append(f'        if _c != {repr(new_column)} and pd.api.types.is_numeric_dtype(result_df[_c]):')
                    code_lines.append(f'            _target_col = _c')
                    code_lines.append(f'            break')
                    target_ref = '_target_col'
                else:
                    target_ref = repr(target_col)

                func_map = {
                    'sum': f'result_df[{target_ref}].sum()',
                    'mean': f'result_df[{target_ref}].mean()',
                    'max': f'result_df[{target_ref}].max()',
                    'min': f'result_df[{target_ref}].min()',
                    'count': f'result_df[{target_ref}].count()',
                    'upper': f'result_df[{target_ref}].astype(str).str.upper()',
                    'lower': f'result_df[{target_ref}].astype(str).str.lower()',
                    'len': f'result_df[{target_ref}].astype(str).str.len()',
                    'strip': f'result_df[{target_ref}].astype(str).str.strip()',
                }
                if func in func_map:
                    code_lines.append(f'    result_df[{repr(new_column)}] = {func_map[func]}')

        elif op_type == 'modify_column':
            col = op.get('column')
            modify_type = op.get('modify_type')
            if modify_type == 'replace':
                find = op.get('find', '')
                replace = op.get('replace', '')
                code_lines.append(f'    result_df[{repr(col)}] = result_df[{repr(col)}].astype(str).str.replace({repr(find)}, {repr(replace)})')
            elif modify_type == 'function':
                func = op.get('function')
                func_map = {
                    'upper': f'result_df[{repr(col)}].astype(str).str.upper()',
                    'lower': f'result_df[{repr(col)}].astype(str).str.lower()',
                    'strip': f'result_df[{repr(col)}].astype(str).str.strip()',
                    'title': f'result_df[{repr(col)}].astype(str).str.title()',
                    'len': f'result_df[{repr(col)}].astype(str).str.len()',
                    'round': f'pd.to_numeric(result_df[{repr(col)}], errors="coerce").round(2)',
                    'abs': f'pd.to_numeric(result_df[{repr(col)}], errors="coerce").abs()',
                    'int': f'pd.to_numeric(result_df[{repr(col)}], errors="coerce").astype("Int64")',
                    'float': f'pd.to_numeric(result_df[{repr(col)}], errors="coerce")',
                }
                if func in func_map:
                    code_lines.append(f'    result_df[{repr(col)}] = {func_map[func]}')
            elif modify_type == 'condition':
                cond_col = op.get('cond_column')
                cond_expr = op.get('cond_expr', '').strip()
                cond_value = op.get('cond_value', '')
                # 解析条件表达式
                m = re.match(r'^\s*(>=|<=|==|!=|>|<|contains)\s*(.+)$', cond_expr)
                if m:
                    op_sym = m.group(1)
                    op_val = m.group(2).strip()
                    if op_sym in ['>', '>=', '<', '<=']:
                        code_lines.append(f'    _mask = pd.to_numeric(result_df[{repr(cond_col)}], errors="coerce") {op_sym} {op_val}')
                    elif op_sym == '==':
                        code_lines.append(f'    _mask = result_df[{repr(cond_col)}].astype(str) == {repr(op_val)}')
                    elif op_sym == '!=':
                        code_lines.append(f'    _mask = result_df[{repr(cond_col)}].astype(str) != {repr(op_val)}')
                    elif op_sym == 'contains':
                        code_lines.append(f'    _mask = result_df[{repr(cond_col)}].astype(str).str.contains({repr(op_val)}, na=False)')
                    code_lines.append(f'    result_df.loc[_mask, {repr(col)}] = {repr(cond_value)}')

        elif op_type == 'merge_files':
            second_file = op.get('second_file')
            merge_type = op.get('merge_type', 'inner')
            merge_col = op.get('merge_column')
            code_lines.append(f'    # 读取第二个文件')
            code_lines.append(f'    _second_file = r"{second_file}"')
            code_lines.append(f'    if _second_file.lower().endswith(".csv"):')
            code_lines.append(f'        _df2 = pd.read_csv(_second_file)')
            code_lines.append(f'    else:')
            code_lines.append(f'        _df2 = pd.read_excel(_second_file)')
            code_lines.append(f'    result_df = result_df.merge(_df2, on={repr(merge_col)}, how="{merge_type}")')

        elif op_type == 'group_by':
            group_cols = op.get('group_columns', [])
            agg_config = op.get('agg_config', [])
            if group_cols and agg_config:
                cols_list_repr = '[' + ', '.join([repr(c) for c in group_cols]) + ']'
                code_lines.append(f'    _group_cols = {cols_list_repr}')
                code_lines.append(f'    _agg_dict = {{}}')
                code_lines.append(f'    _rename_map = {{}}')
                for ac in agg_config:
                    col = ac.get('column')
                    func = ac.get('function')
                    new_name = ac.get('new_name') or f'{col}_{func}'
                    code_lines.append(f'    _agg_dict[{repr(col)}] = {repr(func)}')
                    code_lines.append(f'    _rename_map[{repr(col)}] = {repr(new_name)}')
                code_lines.append(f'    result_df = result_df.groupby(_group_cols, as_index=False).agg(_agg_dict)')
                code_lines.append(f'    result_df = result_df.rename(columns=_rename_map)')

        code_lines.append('')

    code_lines.append('    # 保存结果')
    code_lines.append('    result_df.to_excel(OUTPUT_FILE, index=False)')
    code_lines.append("    print(f'处理完成！结果已保存到 {OUTPUT_FILE}')")
    code_lines.append("    print(f'共 {len(result_df)} 行, {len(result_df.columns)} 列')")
    code_lines.append('')
    code_lines.append('')
    code_lines.append("if __name__ == '__main__':")
    code_lines.append('    main()')

    return '\n'.join(code_lines)


@app.route('/download_result')
def download_result():
    """下载处理结果"""
    filename = request.args.get('filename')
    if not filename:
        # 找最新的结果文件
        files = [f for f in os.listdir(Config.OUTPUT_FOLDER) if f.startswith('result_') and f.endswith('.xlsx')]
        if not files:
            return jsonify({'error': '没有可下载的结果'}), 404
        filename = max(files)

    filepath = os.path.join(Config.OUTPUT_FOLDER, filename)
    if not os.path.exists(filepath):
        return jsonify({'error': '文件不存在'}), 404

    return send_file(filepath, as_attachment=True, download_name=filename)


@app.route('/reset', methods=['POST'])
def reset():
    """重置会话"""
    data = request.get_json() or {}
    session_id = data.get('session_id')
    if session_id and session_id in user_sessions:
        del user_sessions[session_id]
    return jsonify({'success': True})


if __name__ == '__main__':
    print('=' * 50)
    print('Excel标注处理工具启动中...')
    print('访问地址: http://127.0.0.1:5000')
    print('=' * 50)
    app.run(host='0.0.0.0', port=5000, debug=False)
