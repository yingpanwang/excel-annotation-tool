import os

class Config:
    # 文件上传配置
    UPLOAD_FOLDER = 'uploads'
    OUTPUT_FOLDER = 'outputs'
    CODE_FOLDER = 'generated_code'
    PIPELINE_FOLDER = 'pipelines'
    MAX_CONTENT_LENGTH = 100 * 1024 * 1024  # 100MB
    ALLOWED_EXTENSIONS = {'xlsx', 'xls', 'csv'}
    
    # 应用配置
    SECRET_KEY = 'excel-annotation-tool-secret-key'
    DEBUG = True
    
    @staticmethod
    def init_folders():
        """初始化所需文件夹"""
        for folder in [Config.UPLOAD_FOLDER, Config.OUTPUT_FOLDER, Config.CODE_FOLDER, Config.PIPELINE_FOLDER]:
            os.makedirs(folder, exist_ok=True)
