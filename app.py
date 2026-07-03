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


# ===== 全局错误处理：确保所有错误都返回 JSON，前端能拿到具体原因 =====
@app.errorhandler(400)
def bad_request(e):
    msg = e.description if hasattr(e, 'description') else str(e)
    return jsonify({'error': msg}), 400


@app.errorhandler(404)
def not_found(e):
    return jsonify({'error': '请求的资源不存在: ' + str(e.description if hasattr(e, 'description') else e)}), 404


@app.errorhandler(413)
def too_large(e):
    return jsonify({'error': '上传文件过大，请压缩或减少文件大小'}), 413


@app.errorhandler(500)
def server_error(e):
    msg = e.description if hasattr(e, 'description') else str(e)
    return jsonify({'error': '服务器内部错误: ' + str(msg)}), 500


@app.errorhandler(Exception)
def handle_unexpected(e):
    import traceback
    traceback.print_exc()
    return jsonify({'error': '处理出错: ' + str(e)}), 500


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


@app.route('/recent_files')
def recent_files():
    """列出 uploads 目录中最近修改的 5 个文件，供页面快速选用"""
    upload_dir = Config.UPLOAD_FOLDER
    if not os.path.isdir(upload_dir):
        return jsonify({'files': []})

    # 收集所有允许格式的文件，附带修改时间
    candidates = []
    for fname in os.listdir(upload_dir):
        if not allowed_file(fname):
            continue
        fpath = os.path.join(upload_dir, fname)
        if not os.path.isfile(fpath):
            continue
        try:
            mtime = os.path.getmtime(fpath)
        except OSError:
            continue
        candidates.append((fname, fpath, mtime))

    # 按修改时间倒序，取前 5
    candidates.sort(key=lambda x: x[2], reverse=True)
    top = candidates[:5]

    result = []
    for fname, fpath, mtime in top:
        try:
            if fname.lower().endswith('.csv'):
                df = pd.read_csv(fpath, nrows=1)
            else:
                df = pd.read_excel(fpath, nrows=1)
            columns = df.columns.tolist()
            # 读取完整行数（用 len 读一次，文件不大）
            if fname.lower().endswith('.csv'):
                full_df = pd.read_csv(fpath)
            else:
                full_df = pd.read_excel(fpath)
            rows = len(full_df)
        except Exception as e:
            # 读取失败的文件跳过，避免阻塞列表
            continue
        result.append({
            'filename': fname,
            'original_name': fname,
            'columns': columns,
            'rows': rows,
            'column_count': len(columns),
            'mtime': datetime.fromtimestamp(mtime).strftime('%Y-%m-%d %H:%M')
        })

    return jsonify({'files': result})


@app.route('/use_existing_file', methods=['POST'])
def use_existing_file():
    """把 uploads 目录中已有的文件加入当前会话，无需重新上传"""
    data = request.get_json()
    if not data:
        return jsonify({'error': '没有提供参数'}), 400

    filename = data.get('filename')
    if not filename:
        return jsonify({'error': '请指定文件名'}), 400

    # 安全检查：只允许 uploads 目录内的文件，禁止路径穿越
    filepath = os.path.join(Config.UPLOAD_FOLDER, os.path.basename(filename))
    if not os.path.exists(filepath):
        return jsonify({'error': f'文件不存在: {filename}'}), 404
    if not allowed_file(filename):
        return jsonify({'error': f'不支持的文件格式: {filename}'}), 400

    # 获取或创建 session
    session_id = data.get('session_id')
    if not session_id or session_id not in user_sessions:
        session_id = datetime.now().strftime('%Y%m%d%H%M%S%f')
        user_sessions[session_id] = {'files': [], 'operations': []}

    fname = os.path.basename(filepath)
    # 若 session 已包含该文件，直接返回，避免重复
    existing = [f for f in user_sessions[session_id]['files'] if f['filename'] == fname]
    if existing:
        return jsonify({
            'success': True,
            'session_id': session_id,
            'files': user_sessions[session_id]['files'],
            'message': '该文件已在当前会话中'
        })

    try:
        if fname.lower().endswith('.csv'):
            df = pd.read_csv(filepath)
        else:
            df = pd.read_excel(filepath)
    except Exception as e:
        return jsonify({'error': f'读取文件失败: {str(e)}'}), 400

    file_info = {
        'filename': fname,
        'original_name': fname,
        'columns': df.columns.tolist(),
        'rows': len(df),
        'row_count': len(df),
        'column_count': len(df.columns)
    }
    user_sessions[session_id]['files'].append(file_info)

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
        },
        {
            'type': 'regression',
            'name': '回归预测',
            'description': '选择自变量和因变量，自动拟合线性回归并生成预测值'
        },
        {
            'type': 'kmeans_cluster',
            'name': '聚类分析',
            'description': 'K-Means聚类，自动分组并输出聚类标签'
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

            elif op_type == 'regression':
                # 回归预测
                from sklearn.linear_model import LinearRegression
                from sklearn.impute import SimpleImputer
                import numpy as np

                feature_cols = op.get('feature_columns', [])
                target_col = op.get('target_column')
                pred_col = op.get('pred_column', f'{target_col}_预测')
                # 可选: 是否输出模型信息
                show_model_info = op.get('show_model_info', True)

                if not feature_cols or not target_col:
                    raise ValueError('请指定自变量列和因变量列')
                if target_col not in result_df.columns:
                    raise ValueError(f'因变量列不存在: {target_col}')

                # 准备数据
                X_cols = [c for c in feature_cols if c in result_df.columns]
                if not X_cols:
                    raise ValueError(f'自变量列不存在: {feature_cols}')

                # 检查列是否为数值类型（提前给出清晰错误，而非静默转 NaN）
                non_numeric_x = [c for c in X_cols if not pd.api.types.is_numeric_dtype(result_df[c])]
                if non_numeric_x:
                    raise ValueError(
                        f'自变量列必须为数值类型，以下列为非数值列: {non_numeric_x}。'
                        f'请选择数值列（如销量、金额等），文本列无法用于回归。'
                    )
                if not pd.api.types.is_numeric_dtype(result_df[target_col]):
                    raise ValueError(
                        f'因变量列「{target_col}」不是数值类型，无法用于回归。'
                        f'请选择数值列作为预测目标。'
                    )

                # 转换为数值，处理缺失值
                X = result_df[X_cols].apply(pd.to_numeric, errors='coerce')
                y = pd.to_numeric(result_df[target_col], errors='coerce')

                # 只保留 X 和 y 都有值的行
                valid_mask = X.notna().all(axis=1) & y.notna()
                n_valid = int(valid_mask.sum())
                n_total = len(result_df)
                if n_valid < 2:
                    n_missing = n_total - n_valid
                    raise ValueError(
                        f'有效数据太少（{n_valid}/{n_total} 行），至少需要 2 行完整数据。'
                        f'有 {n_missing} 行存在缺失值，请检查数据或更换列。'
                    )

                X_valid = X[valid_mask]
                y_valid = y[valid_mask]

                # 训练模型
                model = LinearRegression()
                model.fit(X_valid, y_valid)

                # 预测（对所有行预测，缺失值用0填充）
                X_pred = X.fillna(0)
                result_df[pred_col] = model.predict(X_pred)

                # 附加模型信息到操作（供代码生成和UI展示）
                op['_model_info'] = {
                    'r2': float(model.score(X_valid, y_valid)),
                    'coef': dict(zip(X_cols, [float(c) for c in model.coef_])),
                    'intercept': float(model.intercept_),
                    'n_samples': len(X_valid),
                }

            elif op_type == 'kmeans_cluster':
                # K-Means 聚类
                from sklearn.cluster import KMeans
                from sklearn.preprocessing import StandardScaler
                import numpy as np

                feature_cols = op.get('feature_columns', [])
                n_clusters = op.get('n_clusters', 3)
                label_col = op.get('label_column', '聚类标签')

                if not feature_cols:
                    raise ValueError('请指定用于聚类的列')
                X_cols = [c for c in feature_cols if c in result_df.columns]
                if not X_cols:
                    raise ValueError(f'聚类列不存在: {feature_cols}')

                # 检查列是否为数值类型（提前给出清晰错误，而非静默转 NaN）
                non_numeric = [c for c in X_cols if not pd.api.types.is_numeric_dtype(result_df[c])]
                if non_numeric:
                    raise ValueError(
                        f'聚类特征列必须为数值类型，以下列为非数值列: {non_numeric}。'
                        f'请选择数值列（如销量、金额等），文本列无法用于聚类。'
                    )

                # 准备数据
                X = result_df[X_cols].apply(pd.to_numeric, errors='coerce')
                valid_mask = X.notna().all(axis=1)
                n_valid = int(valid_mask.sum())
                n_total = len(result_df)
                if n_valid < n_clusters:
                    n_missing = n_total - n_valid
                    raise ValueError(
                        f'有效数据太少（{n_valid}/{n_total} 行），至少需要 {n_clusters} 行完整数据。'
                        f'有 {n_missing} 行存在缺失值，请检查数据、更换列或减少聚类数 K。'
                    )
                X_valid = X[valid_mask]

                # 标准化 + 聚类
                scaler = StandardScaler()
                X_scaled = scaler.fit_transform(X_valid)

                kmeans = KMeans(n_clusters=n_clusters, random_state=42, n_init=10)
                labels = kmeans.fit_predict(X_scaled)

                # 所有行赋标签，无效数据标记为 -1
                result_df[label_col] = -1
                result_df.loc[valid_mask, label_col] = labels
                # 转为可读标签
                result_df[label_col] = result_df[label_col].apply(
                    lambda x: f'簇{x}' if x >= 0 else '异常'
                )

                # 存储聚类信息
                op['_model_info'] = {
                    'n_clusters': n_clusters,
                    'n_valid': len(X_valid),
                    'n_features': len(X_cols),
                    'cluster_sizes': {f'簇{i}': int((labels == i).sum()) for i in range(n_clusters)},
                }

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
    """根据操作生成对应的Python代码（完整可运行，风格贴近手写）"""
    code_lines = []

    # ========== 文件头 ==========
    code_lines.append('# -*- coding: utf-8 -*-')
    code_lines.append('"""')
    code_lines.append('Excel 数据处理脚本')
    code_lines.append(f'生成时间: {datetime.now().strftime("%Y-%m-%d %H:%M:%S")}')
    code_lines.append('"""')
    code_lines.append('')
    code_lines.append('import pandas as pd')
    code_lines.append('import re')
    code_lines.append('')
    code_lines.append('# 输入输出文件路径（按需修改）')
    code_lines.append(f'INPUT_FILE = {repr(main_file)}')
    code_lines.append(f'OUTPUT_FILE = {repr(result_filename)}')
    code_lines.append('')
    code_lines.append('')

    # ========== 辅助函数（仅在有公式计算时才输出）==========
    has_formula = any(
        op.get('type') == 'calculate_column' and op.get('calc_type', 'formula') == 'formula'
        for op in operations
    )
    if has_formula:
        code_lines.append('def eval_formula(df, formula):')
        code_lines.append('    """计算公式，支持用反引号包裹的中文列名，如 `销量` * `单价`"""')
        code_lines.append("    def _replace(m):")
        code_lines.append("        col = m.group(1)")
        code_lines.append('        return f\'df["{col}"]\' if col in df.columns else m.group(0)')
        code_lines.append("    expr = re.sub(r'`([^`]+)`', _replace, formula)")
        code_lines.append("    return eval(expr, {'__builtins__': {}}, {'df': df})")
        code_lines.append('')
        code_lines.append('')

    # ========== 主流程 ==========
    code_lines.append('def main():')
    code_lines.append('    # 读取源文件')
    code_lines.append('    read_fn = pd.read_csv if INPUT_FILE.endswith(".csv") else pd.read_excel')
    code_lines.append('    df = read_fn(INPUT_FILE)')
    code_lines.append('    print(f"读取 {INPUT_FILE}，共 {len(df)} 行 {len(df.columns)} 列")')
    code_lines.append('')

    for i, op in enumerate(operations):
        op_type = op.get('type')
        desc = op.get('description', '')

        # 注释用中文描述操作，更像人写的
        if desc:
            code_lines.append(f'    # {i+1}. {desc}')
        else:
            code_lines.append(f'    # 步骤 {i+1}')

        if op_type == 'rename_column':
            col = op.get('column')
            new_name = op.get('new_name')
            code_lines.append(f'    df = df.rename(columns={{{repr(col)}: {repr(new_name)}}})')

        elif op_type == 'delete_column':
            cols = op.get('columns', [])
            if len(cols) == 1:
                code_lines.append(f'    df = df.drop(columns=[{repr(cols[0])}], errors="ignore")')
            else:
                cols_repr = ', '.join([repr(c) for c in cols])
                code_lines.append(f'    df = df.drop(columns=[{cols_repr}], errors="ignore")')

        elif op_type == 'filter_rows':
            col = op.get('column')
            cond = op.get('condition')
            val = op.get('value')
            if cond in ['>', '>=', '<', '<=']:
                code_lines.append(f'    df = df[pd.to_numeric(df[{repr(col)}], errors="coerce") {cond} {val}]')
            elif cond == '==':
                code_lines.append(f'    df = df[df[{repr(col)}].astype(str) == {repr(val)}]')
            elif cond == '!=':
                code_lines.append(f'    df = df[df[{repr(col)}].astype(str) != {repr(val)}]')
            elif cond == 'contains':
                code_lines.append(f'    df = df[df[{repr(col)}].astype(str).str.contains({repr(val)}, na=False)]')

        elif op_type == 'calculate_column':
            new_column = op.get('new_column')
            calc_type = op.get('calc_type', 'formula')
            if calc_type == 'formula':
                formula = op.get('formula')
                code_lines.append(f'    df[{repr(new_column)}] = eval_formula(df, {repr(formula)})')
            else:
                func = op.get('function')
                target_col = op.get('target_column', '')
                func_map = {
                    'sum': 'sum()', 'mean': 'mean()', 'max': 'max()',
                    'min': 'min()', 'count': 'count()',
                    'upper': 'astype(str).str.upper()',
                    'lower': 'astype(str).str.lower()',
                    'len': 'astype(str).str.len()',
                    'strip': 'astype(str).str.strip()',
                }
                if not target_col:
                    # 自动选第一个数值列
                    code_lines.append('    # 自动选择第一个数值列')
                    code_lines.append(f'    _target = next((c for c in df.columns if c != {repr(new_column)} and pd.api.types.is_numeric_dtype(df[c])), None)')
                    if func in func_map:
                        code_lines.append(f'    df[{repr(new_column)}] = df[_target].{func_map[func]}')
                else:
                    if func in func_map:
                        code_lines.append(f'    df[{repr(new_column)}] = df[{repr(target_col)}].{func_map[func]}')

        elif op_type == 'modify_column':
            col = op.get('column')
            modify_type = op.get('modify_type')

            if modify_type == 'replace':
                find = op.get('find', '')
                replace = op.get('replace', '')
                code_lines.append(f'    df[{repr(col)}] = df[{repr(col)}].astype(str).str.replace({repr(find)}, {repr(replace)})')

            elif modify_type == 'function':
                func = op.get('function')
                # 字符串类函数
                str_funcs = {
                    'upper': 'astype(str).str.upper()',
                    'lower': 'astype(str).str.lower()',
                    'strip': 'astype(str).str.strip()',
                    'title': 'astype(str).str.title()',
                    'len': 'astype(str).str.len()',
                }
                # 数值类函数
                num_funcs = {
                    'round': 'round(2)',
                    'abs': 'abs()',
                    'int': 'astype("Int64")',
                    'float': '',
                }
                if func in str_funcs:
                    code_lines.append(f'    df[{repr(col)}] = df[{repr(col)}].{str_funcs[func]}')
                elif func in num_funcs:
                    code_lines.append(f'    df[{repr(col)}] = pd.to_numeric(df[{repr(col)}], errors="coerce").{num_funcs[func]}')

            elif modify_type == 'condition':
                cond_col = op.get('cond_column')
                cond_expr = op.get('cond_expr', '').strip()
                cond_value = op.get('cond_value', '')
                m = re.match(r'^\s*(>=|<=|==|!=|>|<|contains)\s*(.+)$', cond_expr)
                if m:
                    op_sym = m.group(1)
                    op_val = m.group(2).strip()
                    if op_sym in ['>', '>=', '<', '<=']:
                        code_lines.append(f'    mask = pd.to_numeric(df[{repr(cond_col)}], errors="coerce") {op_sym} {op_val}')
                    elif op_sym == '==':
                        code_lines.append(f'    mask = df[{repr(cond_col)}].astype(str) == {repr(op_val)}')
                    elif op_sym == '!=':
                        code_lines.append(f'    mask = df[{repr(cond_col)}].astype(str) != {repr(op_val)}')
                    elif op_sym == 'contains':
                        code_lines.append(f'    mask = df[{repr(cond_col)}].astype(str).str.contains({repr(op_val)}, na=False)')
                    code_lines.append(f'    df.loc[mask, {repr(col)}] = {repr(cond_value)}')

        elif op_type == 'merge_files':
            second_file = op.get('second_file')
            merge_type = op.get('merge_type', 'inner')
            merge_col = op.get('merge_column')
            code_lines.append(f'    # 读取第二个文件并合并')
            code_lines.append(f'    read_fn2 = pd.read_csv if {repr(second_file)}.endswith(".csv") else pd.read_excel')
            code_lines.append(f'    df2 = read_fn2({repr(second_file)})')
            code_lines.append(f'    df = df.merge(df2, on={repr(merge_col)}, how={repr(merge_type)})')

        elif op_type == 'group_by':
            group_cols = op.get('group_columns', [])
            agg_config = op.get('agg_config', [])
            if group_cols and agg_config:
                # 构建聚合字典
                agg_dict_items = []
                rename_items = []
                for ac in agg_config:
                    col = ac.get('column')
                    func = ac.get('function')
                    new_name = ac.get('new_name') or f'{col}_{func}'
                    agg_dict_items.append(f'{repr(col)}: {repr(func)}')
                    rename_items.append(f'{repr(col)}: {repr(new_name)}')
                agg_dict_str = '{' + ', '.join(agg_dict_items) + '}'
                rename_str = '{' + ', '.join(rename_items) + '}'
                cols_list = '[' + ', '.join([repr(c) for c in group_cols]) + ']'
                code_lines.append(f'    df = (df')
                code_lines.append(f'        .groupby({cols_list}, as_index=False)')
                code_lines.append(f'        .agg({agg_dict_str})')
                code_lines.append(f'        .rename(columns={rename_str}))')

        elif op_type == 'regression':
            feature_cols = op.get('feature_columns', [])
            target_col = op.get('target_column')
            pred_col = op.get('pred_column', f'{target_col}_预测')
            info = op.get('_model_info', {})
            if feature_cols and target_col:
                feat_list = '[' + ', '.join([repr(c) for c in feature_cols]) + ']'
                code_lines.append(f'    from sklearn.linear_model import LinearRegression')
                code_lines.append(f'    feature_cols = {feat_list}')
                code_lines.append(f'    X = df[feature_cols].apply(pd.to_numeric, errors="coerce")')
                code_lines.append(f'    y = pd.to_numeric(df[{repr(target_col)}], errors="coerce")')
                code_lines.append(f'    mask = X.notna().all(axis=1) & y.notna()')
                code_lines.append(f'    model = LinearRegression()')
                code_lines.append(f'    model.fit(X[mask], y[mask])')
                code_lines.append(f'    df[{repr(pred_col)}] = model.predict(X.fillna(0))')
                if info:
                    code_lines.append(f'    print(f"R² = {{model.score(X[mask], y[mask]):.4f}}")')
                    code_lines.append(f'    print("系数:", dict(zip(feature_cols, model.coef_)))')
                    code_lines.append(f'    print("截距:", model.intercept_)')

        elif op_type == 'kmeans_cluster':
            feature_cols = op.get('feature_columns', [])
            n_clusters = op.get('n_clusters', 3)
            label_col = op.get('label_column', '聚类标签')
            info = op.get('_model_info', {})
            if feature_cols:
                feat_list = '[' + ', '.join([repr(c) for c in feature_cols]) + ']'
                code_lines.append(f'    from sklearn.cluster import KMeans')
                code_lines.append(f'    from sklearn.preprocessing import StandardScaler')
                code_lines.append(f'    feature_cols = {feat_list}')
                code_lines.append(f'    X = df[feature_cols].apply(pd.to_numeric, errors="coerce")')
                code_lines.append(f'    mask = X.notna().all(axis=1)')
                code_lines.append(f'    X_scaled = StandardScaler().fit_transform(X[mask])')
                code_lines.append(f'    kmeans = KMeans(n_clusters={n_clusters}, random_state=42, n_init=10)')
                code_lines.append(f'    labels = kmeans.fit_predict(X_scaled)')
                code_lines.append(f'    df[{repr(label_col)}] = -1')
                code_lines.append(f'    df.loc[mask, {repr(label_col)}] = labels')
                code_lines.append(f'    df[{repr(label_col)}] = df[{repr(label_col)}].apply(lambda x: f"簇{{x}}" if x >= 0 else "异常")')

        code_lines.append('')

    # ========== 保存结果 ==========
    code_lines.append('    # 保存结果')
    code_lines.append('    df.to_excel(OUTPUT_FILE, index=False)')
    code_lines.append('    print(f"处理完成，结果已保存到 {OUTPUT_FILE}")')
    code_lines.append('    print(f"共 {len(df)} 行, {len(df.columns)} 列")')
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
