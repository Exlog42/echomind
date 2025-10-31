"use client";

import { useState, useCallback } from "react";
import { FileIcon, defaultStyles } from "react-file-icon";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/components/ui/use-toast";
import { Loader2, Upload, X, CheckCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { api, ApiError } from "@/lib/api";
import { useDropzone } from "react-dropzone";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";

interface DocumentUploadStepsProps {
  knowledgeBaseId: number;
  onComplete?: () => void;
}

interface FileStatus {
  file: File;
  status:
    | "pending"
    | "uploading"
    | "uploaded"
    | "processing"
    | "completed"
    | "error";
  uploadId?: number;
  documentId?: number;
  tempPath?: string;
  error?: string;
}

interface UploadResult {
  upload_id?: number;
  document_id?: number;
  file_name: string;
  status: "exists" | "pending";
  message?: string;
  skip_processing: boolean;
  temp_path?: string;
}

interface TaskResponse {
  tasks: Array<{
    upload_id: number;
    task_id: number;
  }>;
}

interface TaskStatus {
  document_id: number;
  status: "pending" | "processing" | "completed" | "failed";
  error_message?: string;
}

interface TaskStatusMap {
  [key: number]: TaskStatus;
}

interface TaskStatusResponse {
  [key: string]: TaskStatus;
}

export function DocumentUploadSteps({
  knowledgeBaseId,
  onComplete,
}: DocumentUploadStepsProps) {
  const [files, setFiles] = useState<FileStatus[]>([]);
  const [taskStatuses, setTaskStatuses] = useState<{
    [key: number]: TaskStatus;
  }>({});
  const [isLoading, setIsLoading] = useState(false);
  const [chunkSize, setChunkSize] = useState(1000);
  const [chunkOverlap, setChunkOverlap] = useState(200);
  const { toast } = useToast();

  const onDrop = useCallback((acceptedFiles: File[]) => {
    setFiles((prev) => [
      ...prev,
      ...acceptedFiles.map((file) => ({
        file,
        status: "pending" as const,
      })),
    ]);
  }, []);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      "application/pdf": [".pdf"],
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        [".docx"],
      "text/plain": [".txt"],
      "text/markdown": [".md"],
    },
  });

  const removeFile = (file: File) => {
    setFiles((prev) => prev.filter((f) => f.file !== file));
  };

  // Poll task status
  const pollTaskStatus = async (taskIds: number[]) => {
    const poll = async () => {
      try {
        const response = (await api.get(
          `/api/knowledge-base/${knowledgeBaseId}/documents/tasks?task_ids=${taskIds.join(
            ","
          )}`
        )) as TaskStatusResponse;

        const data = Object.entries(response).reduce<TaskStatusMap>(
          (acc, [key, value]) => ({
            ...acc,
            [parseInt(key)]: value,
          }),
          {}
        );

        setTaskStatuses(data);

        // Update file statuses based on task statuses
        setFiles((prev) =>
          prev.map((f) => {
            const task = Object.values(data).find(
              (t) => t.document_id === f.uploadId
            );
            if (task) {
              if (task.status === "completed") {
                return { ...f, status: "completed" };
              } else if (task.status === "failed") {
                return {
                  ...f,
                  status: "error",
                  error: task.error_message || "Processing failed",
                };
              } else if (task.status === "processing") {
                return { ...f, status: "processing" };
              }
            }
            return f;
          })
        );

        const allDone = Object.values(data).every(
          (task) => task.status === "completed" || task.status === "failed"
        );

        if (allDone) {
          setIsLoading(false);
          const hasErrors = Object.values(data).some(
            (task) => task.status === "failed"
          );
          if (!hasErrors) {
            toast({
              title: "处理完成",
              description: "所有文档已成功处理",
            });
            onComplete?.();
          } else {
            toast({
              title: "部分文档处理失败",
              description: "请查看错误信息",
              variant: "destructive",
            });
          }
        } else {
          setTimeout(poll, 2000);
        }
      } catch (error) {
        setIsLoading(false);
        toast({
          title: "状态检查错误",
          description:
            error instanceof ApiError ? error.message : "出了点问题",
          variant: "destructive",
        });
      }
    };

    poll();
  };

  // Upload and auto-process
  const handleUploadAndProcess = async () => {
    const pendingFiles = files.filter((f) => f.status === "pending");
    if (pendingFiles.length === 0) return;

    setIsLoading(true);
    try {
      // Step 1: Upload files
      const formData = new FormData();
      pendingFiles.forEach((fileStatus) => {
        formData.append("files", fileStatus.file);
      });

      const uploadData = (await api.post(
        `/api/knowledge-base/${knowledgeBaseId}/documents/upload`,
        formData,
        {
          headers: {},
        }
      )) as UploadResult[];

      // Update file statuses
      setFiles((prev) =>
        prev.map((f) => {
          const uploadResult = uploadData.find(
            (d) => d.file_name === f.file.name
          );
          if (uploadResult) {
            if (uploadResult.status === "exists") {
              return {
                ...f,
                status: "completed",
                documentId: uploadResult.document_id,
                error: uploadResult.message,
              };
            } else {
              return {
                ...f,
                status: "uploaded",
                uploadId: uploadResult.upload_id,
                tempPath: uploadResult.temp_path,
              };
            }
          }
          return f;
        })
      );

      // Step 2: Auto-process uploaded files
      const resultsToProcess = uploadData
        .filter((r) => r.status === "pending")
        .map((r) => ({
          upload_id: r.upload_id!,
          file_name: r.file_name,
          status: "pending" as const,
          skip_processing: false,
          temp_path: r.temp_path!,
          chunk_size: chunkSize,
          chunk_overlap: chunkOverlap,
        }));

      if (resultsToProcess.length > 0) {
        const processData = (await api.post(
          `/api/knowledge-base/${knowledgeBaseId}/documents/process`,
          resultsToProcess
        )) as TaskResponse;

        // Initialize task statuses
        const initialStatuses = processData.tasks.reduce<TaskStatusMap>(
          (acc, task) => ({
            ...acc,
            [task.task_id]: {
              document_id: task.upload_id,
              status: "pending" as const,
            },
          }),
          {}
        );
        setTaskStatuses(initialStatuses);

        // Start polling
        pollTaskStatus(processData.tasks.map((t) => t.task_id));

        toast({
          title: "上传成功",
          description: `${uploadData.length} 个文件已上传，正在后台处理...`,
        });
      } else {
        setIsLoading(false);
        toast({
          title: "上传完成",
          description: "所有文件已处理",
        });
      }
    } catch (error) {
      setIsLoading(false);
      toast({
        title: "上传失败",
        description:
          error instanceof ApiError ? error.message : "出了点问题",
        variant: "destructive",
      });
    }
  };

  return (
    <div className="w-full max-w-4xl mx-auto">
      <Card className="p-6">
        <div className="space-y-4">
          <div
            {...getRootProps()}
            className={cn(
              "border-2 border-dashed rounded-lg p-8 text-center transition-colors",
              isDragActive
                ? "border-primary bg-primary/5"
                : "hover:border-primary/50"
            )}
          >
            <input {...getInputProps()} />
            <Upload className="w-12 h-12 mx-auto text-muted-foreground" />
            <p className="mt-2 text-sm font-medium">拖放文件到这里或点击上传</p>
            <p className="text-xs text-muted-foreground">
              支持 PDF, DOCX, TXT, 和 MD 文件
            </p>
          </div>

          <Accordion type="single" collapsible className="w-full">
            <AccordionItem value="settings">
              <AccordionTrigger>高级设置</AccordionTrigger>
              <AccordionContent>
                <div className="grid gap-4 md:grid-cols-2 pt-4">
                  <div className="space-y-2">
                    <Label htmlFor="chunk-size">Chunk Size (tokens)</Label>
                    <Input
                      id="chunk-size"
                      type="number"
                      value={chunkSize}
                      onChange={(e) => setChunkSize(parseInt(e.target.value))}
                      disabled={isLoading}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="chunk-overlap">
                      Chunk Overlap (tokens)
                    </Label>
                    <Input
                      id="chunk-overlap"
                      type="number"
                      value={chunkOverlap}
                      onChange={(e) =>
                        setChunkOverlap(parseInt(e.target.value))
                      }
                      disabled={isLoading}
                    />
                  </div>
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>

          {files.length > 0 && (
            <div className="space-y-2 max-h-[400px] overflow-y-auto">
              {files.map((fileStatus) => (
                <div
                  key={fileStatus.file.name}
                  className="flex items-center justify-between p-4 rounded-lg border"
                >
                  <div className="flex items-center space-x-4 flex-1">
                    <div className="w-8 h-8">
                      <FileIcon
                        extension={fileStatus.file.name.split(".").pop()}
                        {...defaultStyles[
                          fileStatus.file.name
                            .split(".")
                            .pop() as keyof typeof defaultStyles
                        ]}
                      />
                    </div>
                    <div className="flex-1">
                      <p className="text-sm font-medium">
                        {fileStatus.file.name}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {(fileStatus.file.size / 1024 / 1024).toFixed(2)} MB
                      </p>
                      <div className="flex items-center space-x-2 mt-1">
                        {fileStatus.status === "pending" && (
                          <span className="text-xs text-muted-foreground">
                            等待上传
                          </span>
                        )}
                        {fileStatus.status === "uploading" && (
                          <span className="text-xs text-blue-500">
                            上传中...
                          </span>
                        )}
                        {fileStatus.status === "uploaded" && (
                          <span className="text-xs text-yellow-500">
                            已上传，等待处理
                          </span>
                        )}
                        {fileStatus.status === "processing" && (
                          <span className="text-xs text-blue-500">
                            处理中...
                          </span>
                        )}
                        {fileStatus.status === "completed" && (
                          <span className="text-xs text-green-500 flex items-center">
                            <CheckCircle className="h-3 w-3 mr-1" />
                            已完成
                          </span>
                        )}
                        {fileStatus.status === "error" && (
                          <span className="text-xs text-red-500">
                            {fileStatus.error || "处理失败"}
                          </span>
                        )}
                      </div>
                      {(fileStatus.status === "processing" ||
                        fileStatus.status === "uploaded") && (
                        <Progress
                          value={fileStatus.status === "processing" ? 50 : 25}
                          className="w-full mt-2"
                        />
                      )}
                    </div>
                  </div>
                  {fileStatus.status === "pending" && (
                    <button
                      onClick={() => removeFile(fileStatus.file)}
                      className="p-1 hover:bg-accent rounded-full"
                      disabled={isLoading}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          <Button
            onClick={handleUploadAndProcess}
            disabled={!files.some((f) => f.status === "pending") || isLoading}
            className="w-full"
          >
            {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {isLoading ? "上传并处理中..." : "上传并处理"}
          </Button>
        </div>
      </Card>
    </div>
  );
}