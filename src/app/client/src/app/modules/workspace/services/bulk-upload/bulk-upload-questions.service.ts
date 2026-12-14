import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { DataService, ContentService } from '@sunbird/core';
import { ConfigService } from "@sunbird/shared";

@Injectable({
  providedIn: 'root'
})
export class BulkUploadQuestionsService {

  constructor(
    private http: HttpClient,
    private contentService: ContentService,
    private configService: ConfigService
  ) {}

  uploadQuestions(file: File): Observable<any> {
    const formData = new FormData();
    formData.append('file', file);
    return this.http.post(this.configService.urlConFig.URLS.QUESTIONS.CSV_UPLOAD, formData);
  }

  bulkCreateQuestions(questions: any[]): Observable<any> {
    const headers = {
      'X-User-ID': DataService.userId,
      'X-Channel-ID': this.contentService.channelId
    };

    return this.http.post(
      this.configService.urlConFig.URLS.QUESTIONS.BULK_CREATE,
      { questions },
      { headers }
    );
  }
}