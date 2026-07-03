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


from strategies import OPERATION_REGISTRY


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


@app.route('/dag')
def dag_editor():
    """DAG可视化编辑器页面"""
    return render_template('dag.html')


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
            'type': 'map_values',
            'name': '列值映射',
            'description': '将列中的值按自定义键值对映射替换'
        },
        {
            'type': 'kmeans_cluster',
            'name': '聚类分析',
            'description': 'K-Means聚类，自动分组并支持自定义标签名'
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

    # 执行操作 — 策略模式分发
    try:
        for op in operations:
            op_type = op.get('type')
            strategy = OPERATION_REGISTRY.get(op_type)
            if strategy is None:
                raise ValueError(f'不支持的操作: {op_type}')
            result_df = strategy.execute(result_df, op)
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
        desc = op.get('description', '')
        code_lines.append(f'    # {i+1}. {desc}' if desc else f'    # 步骤 {i+1}')
        strategy = OPERATION_REGISTRY.get(op.get('type'))
        if strategy:
            code_lines.extend(strategy.generate_code(op))

    code_lines.append('')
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


# ===== 流水线管理 =====
@app.route('/api/pipelines', methods=['GET'])
def list_pipelines():
    """列出所有已保存的流水线"""
    pipeline_dir = Config.PIPELINE_FOLDER
    if not os.path.isdir(pipeline_dir):
        return jsonify({'pipelines': []})
    result = []
    for fname in sorted(os.listdir(pipeline_dir)):
        if fname.endswith('.json'):
            fpath = os.path.join(pipeline_dir, fname)
            try:
                import json
                with open(fpath, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                result.append({
                    'name': fname[:-5],
                    'label': data.get('label', fname[:-5]),
                    'saved_at': data.get('saved_at', ''),
                    'node_count': len(data.get('nodes', [])),
                    'edge_count': len(data.get('edges', [])),
                })
            except Exception:
                continue
    result.sort(key=lambda x: x.get('saved_at', ''), reverse=True)
    return jsonify({'pipelines': result})


@app.route('/api/pipelines', methods=['POST'])
def save_pipeline():
    """保存流水线"""
    data = request.get_json()
    if not data:
        return jsonify({'error': '没有提供数据'}), 400
    name = (data.get('name') or 'pipeline').strip()
    if not name:
        return jsonify({'error': '请输入流水线名称'}), 400
    # 安全文件名
    import re as _re
    safe_name = _re.sub(r'[\\/:*?"<>|]', '_', name)
    pipeline_data = {
        'label': name,
        'saved_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'nodes': data.get('nodes', []),
        'edges': data.get('edges', []),
        'main_file': data.get('main_file', ''),
    }
    fpath = os.path.join(Config.PIPELINE_FOLDER, safe_name + '.json')
    import json
    with open(fpath, 'w', encoding='utf-8') as f:
        json.dump(pipeline_data, f, ensure_ascii=False, indent=2)
    return jsonify({'success': True, 'name': safe_name})


@app.route('/api/pipelines/<name>', methods=['GET'])
def load_pipeline(name):
    """加载流水线"""
    safe_name = re.sub(r'[\\/:*?"<>|]', '_', name)
    fpath = os.path.join(Config.PIPELINE_FOLDER, safe_name + '.json')
    if not os.path.exists(fpath):
        return jsonify({'error': '流水线不存在'}), 404
    import json
    with open(fpath, 'r', encoding='utf-8') as f:
        data = json.load(f)
    return jsonify({'success': True, 'pipeline': data})


@app.route('/api/pipelines/<name>', methods=['DELETE'])
def delete_pipeline(name):
    """删除流水线"""
    safe_name = re.sub(r'[\\/:*?"<>|]', '_', name)
    fpath = os.path.join(Config.PIPELINE_FOLDER, safe_name + '.json')
    if os.path.exists(fpath):
        os.remove(fpath)
        return jsonify({'success': True})
    return jsonify({'error': '流水线不存在'}), 404


if __name__ == '__main__':
    print('=' * 50)
    print('Excel标注处理工具启动中...')
    print('访问地址: http://127.0.0.1:5000')
    print('=' * 50)
    app.run(host='0.0.0.0', port=5000, debug=False)
